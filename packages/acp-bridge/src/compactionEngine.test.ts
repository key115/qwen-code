/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { TurnBoundaryCompactionEngine } from './compactionEngine.js';
import { EventBus } from './eventBus.js';
import { createTranscriptExecutionLifecycleUpdate } from './transcript-replay.js';
import type { BridgeEvent } from './eventBus.js';

// 【補足】このファイルの役割: compactionEngine.ts の TurnBoundaryCompactionEngine
// （セッションのイベントを再接続時リプレイ用に圧縮・保持するエンジン）の単体テスト。
// エンジンは EventBus（eventBus.ts）から publish ごとに ingest() で呼ばれ、
// session-control-plane.ts の createSessionEventBus() でセッションごとに生成される。
// 主な検証範囲:
// 1. ターン境界（turn_complete / turn_error）での畳み込み: テキスト/思考チャンクの連結、
//    ツール呼び出しの最終状態への畳み込み、一時イベントの除去、順序の維持
// 2. 畳み込み済みリプレイウィンドウのバイト上限と、古いセグメントの削除（eviction）
// 3. 実行中ターンの liveJournal（full / summary の 2 系統）の上限、マーカー、適応的成長
// 4. seed() / seedReplayEvents() による永続化済み状態からの復元と、ページング用 recordId アンカー
// 5. サブエージェント（parentToolCallId）ごとのテキスト分離、ターン帰属情報（promptId 等）の保持
// 先頭の make* 関数群は、ACP の session/update 通知を模した BridgeEvent を作るテスト用ファクトリ。

// 【補足】エージェントの応答テキストの断片（agent_message_chunk）を表す BridgeEvent を作る。
// id は EventBus が振る連番のイベント ID、v はイベントスキーマのバージョン。
function makeTextChunk(id: number, text: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  };
}

// 【補足】_meta.qwenDiscreteMessage: true を持つ「個別メッセージ」のテキストチャンクを作る
// （例: todo_stop_guard による再試行メッセージ）。こうしたチャンクは他のチャンクと連結されずに
// 独立したイベントとして残ることを検証するために使う。
function makeDiscreteTextChunk(
  id: number,
  text: string,
  attempt: number,
): BridgeEvent {
  const event = makeTextChunk(id, text);
  (event.data as { update: Record<string, unknown> }).update['_meta'] = {
    source: 'todo_stop_guard',
    qwenDiscreteMessage: true,
    attempt,
    maxAttempts: 2,
  };
  return event;
}

// 【補足】モデルの思考（reasoning）の断片（agent_thought_chunk）を作る。
function makeThoughtChunk(id: number, text: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text },
      },
    },
  };
}

// 【補足】ユーザー入力（user_message_chunk）を作る。ユーザーメッセージはマージされずそのまま残る。
function makeUserMessage(id: number, text: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text },
      },
    },
  };
}

// 【補足】ツール呼び出しの開始（tool_call）と、その後の状態更新（tool_call_update）を作る。
// エンジンは同じ toolCallId の一連のイベントを、ターン完了時に最終状態の 1 イベントへ畳み込む。
// extra でタイトルや _meta など任意のフィールドを追加できる（スプレッド構文 `...extra` で展開）。
function makeToolCall(
  id: number,
  toolCallId: string,
  status: string,
  extra: Record<string, unknown> = {},
): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'tool_call',
        toolCallId,
        status,
        ...extra,
      },
    },
  };
}

function makeToolCallUpdate(
  id: number,
  toolCallId: string,
  status: string,
  extra: Record<string, unknown> = {},
): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status,
        ...extra,
      },
    },
  };
}

// 【補足】ターン境界イベント。turn_complete（正常終了）と turn_error（エラー/キャンセル終了）の
// どちらでも、それまでのターンが畳み込まれ liveJournal がクリアされる。
function makeTurnComplete(id: number): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'turn_complete',
    data: { stopReason: 'end_turn' },
  };
}

function makeTurnError(id: number): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'turn_error',
    data: { error: 'cancelled' },
  };
}

// 【補足】ツール実行の許可要求（permission_request）とその解決（permission_resolved）、
// モデル切り替え（model_switched）、利用可能コマンド一覧の更新（available_commands_update）を作る。
// いずれも畳み込み時の扱い（保持 / 最新のみ保持）を検証するために使う。
function makePermissionRequest(id: number, requestId: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'permission_request',
    data: { requestId, request: { tool: 'Bash', command: 'ls' } },
  };
}

function makePermissionResolved(id: number, requestId: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'permission_resolved',
    data: { requestId, outcome: 'approved' },
  };
}

function makeModelSwitched(id: number, modelId: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'model_switched',
    data: { modelId },
  };
}

function makeAvailableCommandsUpdate(id: number): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'available_commands_update',
        commands: ['/help'],
      },
    },
  };
}

// 【補足】サブエージェント（Task ツールなどから起動された子エージェント）が出力したチャンクを作る。
// _meta.parentToolCallId はそのサブエージェントを起動した親ツール呼び出しの ID で、
// エンジンはこの値ごとに別々の「スロット」でテキストをマージする（異なる親同士は混ぜない）。
function makeTextChunkWithParent(
  id: number,
  text: string,
  parentToolCallId: string,
): BridgeEvent {
  const event = makeTextChunk(id, text);
  (event.data as { update: Record<string, unknown> }).update['_meta'] = {
    parentToolCallId,
    subagentType: 'general-purpose',
  };
  return event;
}

function makeThoughtChunkWithParent(
  id: number,
  text: string,
  parentToolCallId: string,
): BridgeEvent {
  const event = makeThoughtChunk(id, text);
  (event.data as { update: Record<string, unknown> }).update['_meta'] = {
    parentToolCallId,
    subagentType: 'general-purpose',
  };
  return event;
}

// 【補足】イベント列から session_update の content.text だけを取り出す検証用ヘルパー。
// `?.`（オプショナルチェーン）は途中が undefined/null なら undefined を返す演算子、
// `??` は左辺が undefined/null のときだけ右辺を使う演算子（Java の Optional.orElse に近い）。
function extractTexts(events: BridgeEvent[]): string[] {
  return events
    .filter((e) => e.type === 'session_update')
    .map((e) => {
      const data = e.data as { update?: { content?: { text?: string } } };
      return data?.update?.content?.text ?? '';
    })
    .filter((t) => t !== '');
}

// 【補足】チャンクの「出所・帰属」を表すテスト用の型。
// - parentToolCallId / subagentType / agent / backgroundTurn: どのエージェントの出力か
// - sourceRecordIds: 永続化トランスクリプト上のレコード ID（_meta.qwenTranscript に入る）
// - promptId / originatorClientId / sessionId: どのプロンプト・クライアント・セッションに属するか
// これらが異なるチャンク同士はマージしてはならない、という検証に使う。
type ChunkIdentity = {
  parentToolCallId?: string;
  subagentType?: string;
  sourceRecordIds?: string[];
  agent?: unknown;
  backgroundTurn?: unknown;
  promptId?: string;
  originatorClientId?: string;
  sessionId?: string;
};

// 【補足】イベントに ChunkIdentity を書き込む（引数のイベントを直接変更して返す）。
// `...(cond ? {} : { key: value })` は「値があるときだけそのキーを含める」ための条件付き
// スプレッドの書き方。sessionId は update ではなく event.data の直下に置かれる点に注意。
function withIdentity(
  event: BridgeEvent,
  identity: ChunkIdentity,
): BridgeEvent {
  const update = (event.data as { update: Record<string, unknown> }).update;
  if (
    identity.parentToolCallId !== undefined ||
    identity.subagentType !== undefined ||
    identity.sourceRecordIds !== undefined ||
    identity.agent !== undefined ||
    identity.backgroundTurn !== undefined
  ) {
    update['_meta'] = {
      ...(identity.parentToolCallId === undefined
        ? {}
        : { parentToolCallId: identity.parentToolCallId }),
      ...(identity.subagentType === undefined
        ? {}
        : { subagentType: identity.subagentType }),
      ...(identity.agent === undefined ? {} : { agent: identity.agent }),
      ...(identity.backgroundTurn === undefined
        ? {}
        : { backgroundTurn: identity.backgroundTurn }),
      ...(identity.sourceRecordIds === undefined
        ? {}
        : {
            qwenTranscript: {
              sourceRecordIds: identity.sourceRecordIds,
            },
          }),
    };
  }
  event.promptId = identity.promptId;
  event.originatorClientId = identity.originatorClientId;
  if (identity.sessionId !== undefined) {
    event.data = {
      sessionId: identity.sessionId,
      ...(event.data as Record<string, unknown>),
    };
  }
  return event;
}

describe('TurnBoundaryCompactionEngine', () => {
  // 【補足】検証内容: _meta.toolLifecycle（ツールの開始/終了フェーズ）だけを持つ tool_call_update は、
  // 対応する tool_call が無くても、ツールカードとして 1 つに畳み込まれずに個別のまま残ること。
  // 結果は lifecycle 2 件 + turn_complete 1 件の計 3 件。
  it('preserves independent lifecycle transitions without constructing compacted tool cards', () => {
    const engine = new TurnBoundaryCompactionEngine();
    for (const [id, phase] of [
      [1, 'started'],
      [2, 'ended'],
    ] as const)
      engine.ingest({
        id,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'orphan',
            _meta: { toolLifecycle: { v: 1, phase } },
          },
        },
      });
    engine.ingest(makeTurnComplete(3));
    const frames = engine.snapshot().compactedTurns;
    expect(frames).toHaveLength(3);
    expect(
      frames
        .slice(0, 2)
        .map(
          (event) =>
            (event.data as { update: { sessionUpdate: string } }).update
              .sessionUpdate,
        ),
    ).toEqual(['tool_call_update', 'tool_call_update']);
  });

  // 【補足】検証内容: LLM リクエスト実行のライフサイクルフレーム（transcript-replay.ts の
  // createTranscriptExecutionLifecycleUpdate() で作る started/ended）が、親ツールの有無に関わらず
  // ターン完了後も元の形のまま compactedTurns に残り、liveJournal は空になること。
  // 2 回の試行（attempt-1, attempt-2）× 2 フェーズ = 4 フレームを入れている。
  it.each([undefined, 'parent-tool'])(
    'preserves request lifecycle frames after a turn completes (parent=%s)',
    (parentToolCallId) => {
      const engine = new TurnBoundaryCompactionEngine();
      const frames: BridgeEvent[] = [];
      for (const executionId of ['attempt-1', 'attempt-2']) {
        for (const phase of ['started', 'ended'] as const) {
          frames.push({
            v: 1,
            id: frames.length + 1,
            type: 'session_update',
            data: {
              update: createTranscriptExecutionLifecycleUpdate(
                {
                  v: 1,
                  kind: 'request',
                  sessionId: 'session',
                  promptId: 'prompt',
                  executionId,
                  model: 'model',
                  startedAt: 100,
                  ...(phase === 'started'
                    ? { phase }
                    : {
                        phase,
                        endedAt: 110,
                        durationMs: 10,
                        outcome: 'success',
                      }),
                },
                { extra: { parentToolCallId } },
              ),
            },
          });
        }
      }
      frames.forEach((frame) => engine.ingest(frame));
      engine.ingest(makeTextChunk(5, 'answer'));
      engine.ingest(makeTurnComplete(6));
      const snapshot = engine.snapshot();
      expect(snapshot.compactedTurns.slice(0, 4)).toEqual(frames);
      expect(snapshot.liveJournal).toEqual([]);
    },
  );

  // 【補足】検証内容: _meta.hookLifecycle（フック実行の状態）を持つ空テキストのチャンクは、
  // 後続の通常テキストとマージされずに元のイベントのまま残ること（フック表示の情報を失わない）。
  it('preserves hook metadata through text compaction', () => {
    const engine = new TurnBoundaryCompactionEngine();
    const frame: BridgeEvent = {
      v: 1,
      id: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { hookLifecycle: { executionId: 'hook', phase: 'started' } },
        },
      },
    };
    engine.ingest(frame);
    engine.ingest(makeTextChunk(2, 'answer'));
    engine.ingest(makeTurnComplete(3));
    expect(engine.snapshot().compactedTurns[0]).toEqual(frame);
  });

  // 【補足】基本的な畳み込み: 連続したテキスト/思考チャンクが turn_complete 時に 1 イベントへ
  // 連結されること、ただし出所の異なるもの（スラッシュコマンド出力、個別メッセージ、ユーザー入力）は
  // 混ぜないことを検証する。
  describe('basic compaction', () => {
    // 【補足】検証内容: 3 つのテキストチャンクが 'Hello world' の 1 イベントになり、その id は
    // 最後のチャンクの id（3）になること。snapshot() の lastEventId は最後に取り込んだ id。
    it('merges consecutive text chunks into a single event on turn_complete', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'Hello'));
      engine.ingest(makeTextChunk(2, ' '));
      engine.ingest(makeTextChunk(3, 'world'));
      engine.ingest(makeTurnComplete(4));

      const snap = engine.snapshot();
      expect(snap.compactedTurns).toHaveLength(2); // merged text + turn_complete （マージ済みテキスト + turn_complete）
      expect(snap.liveJournal).toHaveLength(0);
      expect(snap.lastEventId).toBe(4);

      const textEvent = snap.compactedTurns[0]!;
      expect(textEvent.id).toBe(3); // last chunk's id （最後のチャンクの id）
      expect(textEvent.type).toBe('session_update');
      const data = textEvent.data as {
        update: { sessionUpdate: string; content: { text: string } };
      };
      expect(data.update.sessionUpdate).toBe('agent_message_chunk');
      expect(data.update.content.text).toBe('Hello world');
    });

    // 【補足】検証内容: _meta.source: 'slash_command' のチャンク（スラッシュコマンドの出力）は
    // 同じ出所同士でだけ連結され、前後のモデル応答とは別イベントになること。
    // 混ざるとクライアントがコマンド出力をモデルの発言として表示してしまう。
    it('keeps slash-command output separate from model replies in compacted turns', () => {
      const engine = new TurnBoundaryCompactionEngine();
      const commandChunk = (id: number, text: string): BridgeEvent => {
        const event = makeTextChunk(id, text);
        (event.data as { update: Record<string, unknown> }).update['_meta'] = {
          source: 'slash_command',
        };
        return event;
      };
      engine.ingest(makeTextChunk(1, 'Earlier reply.'));
      engine.ingest(commandChunk(2, 'Skill notice. '));
      engine.ingest(commandChunk(3, 'Some skills omitted.'));
      engine.ingest(makeTextChunk(4, 'Model '));
      engine.ingest(makeTextChunk(5, 'reply.'));
      engine.ingest(makeTurnComplete(6));

      const events = engine.snapshot().compactedTurns;
      expect(extractTexts(events)).toEqual([
        'Earlier reply.',
        'Skill notice. Some skills omitted.',
        'Model reply.',
      ]);
      expect(events[0]).not.toHaveProperty('data.update._meta.source');
      expect(events[1]).toHaveProperty(
        'data.update._meta.source',
        'slash_command',
      );
      expect(events[2]).not.toHaveProperty('data.update._meta.source');
    });

    it('merges consecutive thought chunks', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeThoughtChunk(1, 'Let me '));
      engine.ingest(makeThoughtChunk(2, 'think...'));
      engine.ingest(makeTextChunk(3, 'Answer'));
      engine.ingest(makeTurnComplete(4));

      const snap = engine.snapshot();
      expect(snap.compactedTurns).toHaveLength(3); // thought + text + turn_complete （思考 + テキスト + turn_complete）

      const thoughtEvent = snap.compactedTurns[0]!;
      const data = thoughtEvent.data as {
        update: { sessionUpdate: string; content: { text: string } };
      };
      expect(data.update.sessionUpdate).toBe('agent_thought_chunk');
      expect(data.update.content.text).toBe('Let me think...');
    });

    // 【補足】検証内容: qwenDiscreteMessage のチャンクは同じ source 同士でも連結されず、
    // それぞれの _meta（attempt など）と id を保ったまま個別に残ること。
    it('preserves discrete agent messages and their metadata', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'Before'));
      engine.ingest(makeDiscreteTextChunk(2, 'Guard one', 1));
      engine.ingest(makeDiscreteTextChunk(3, 'Guard two', 2));
      engine.ingest(makeDiscreteTextChunk(4, 'Guard exhausted', 2));
      engine.ingest(makeTextChunk(5, 'After'));
      engine.ingest(makeTurnComplete(6));

      const events = engine.snapshot().compactedTurns;
      expect(extractTexts(events)).toEqual([
        'Before',
        'Guard one',
        'Guard two',
        'Guard exhausted',
        'After',
      ]);
      const guardEvents = events.filter((event) => {
        const data = event.data as {
          update?: { _meta?: Record<string, unknown> };
        };
        return data.update?._meta?.['source'] === 'todo_stop_guard';
      });
      expect(guardEvents).toHaveLength(3);
      expect(
        guardEvents.map((event) => {
          const data = event.data as {
            update: { _meta: Record<string, unknown> };
          };
          return data.update._meta['attempt'];
        }),
      ).toEqual([1, 2, 2]);
      expect(guardEvents.map((event) => event.id)).toEqual([2, 3, 4]);
    });

    // 【補足】検証内容: バックグラウンドタスク通知のような汎用の個別メッセージ（テキスト・思考の両方）も
    // ターン境界での畳み込みで分離されたまま残り、通常の思考/テキストとも混ざらないこと。
    it('keeps generic discrete message and thought chunks separate at turn boundaries', () => {
      const makeDiscrete = (
        makeChunk: (id: number, text: string) => BridgeEvent,
        id: number,
        text: string,
        taskId: string,
      ): BridgeEvent => {
        const event = makeChunk(id, text);
        (event.data as { update: Record<string, unknown> }).update['_meta'] = {
          qwenDiscreteMessage: true,
          backgroundTask: { taskId },
        };
        return event;
      };
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'Before'));
      engine.ingest(makeDiscrete(makeTextChunk, 2, 'notify-a', 'task-a'));
      engine.ingest(makeDiscrete(makeTextChunk, 3, 'notify-b', 'task-b'));
      engine.ingest(makeDiscrete(makeThoughtChunk, 4, 'thought-a', 'task-a'));
      engine.ingest(makeDiscrete(makeThoughtChunk, 5, 'thought-b', 'task-b'));
      engine.ingest(makeThoughtChunk(6, 'ordinary'));
      engine.ingest(makeTextChunk(7, 'After'));
      engine.ingest(makeTurnComplete(8));

      const events = engine.snapshot().compactedTurns;
      expect(extractTexts(events)).toEqual([
        'Before',
        'notify-a',
        'notify-b',
        'thought-a',
        'thought-b',
        'ordinary',
        'After',
      ]);
      const discrete = events.filter((event) => {
        const data = event.data as {
          update?: { _meta?: { qwenDiscreteMessage?: boolean } };
        };
        return data.update?._meta?.qwenDiscreteMessage === true;
      });
      expect(discrete.map((event) => event.id)).toEqual([2, 3, 4, 5]);
      expect(
        discrete.map(
          (event) =>
            (
              event.data as {
                update: { _meta: { backgroundTask: { taskId: string } } };
              }
            ).update._meta.backgroundTask.taskId,
        ),
      ).toEqual(['task-a', 'task-b', 'task-a', 'task-b']);
    });

    it('keeps user messages as-is', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeUserMessage(1, 'How are you?'));
      engine.ingest(makeTextChunk(2, 'I am fine'));
      engine.ingest(makeTurnComplete(3));

      const snap = engine.snapshot();
      expect(snap.compactedTurns).toHaveLength(3);
      const data = snap.compactedTurns[0]!.data as {
        update: { sessionUpdate: string; content: { text: string } };
      };
      expect(data.update.sessionUpdate).toBe('user_message_chunk');
      expect(data.update.content.text).toBe('How are you?');
      expect(snap.compactedTurns[0]!.id).toBe(1);
    });
  });

  // 【補足】ツール呼び出しの畳み込み: 同じ toolCallId の tool_call と後続の tool_call_update 群を、
  // 最初の位置に 1 イベントとして残し、フィールドは後勝ちでマージする。
  describe('tool call folding', () => {
    // 【補足】検証内容: 開始時の title と最後の rawOutput / status が 1 イベントにまとまり、
    // id は最後の更新の id、イベント直下の _meta（serverTimestamp など）もキー単位で後勝ちマージ
    // される（source: 'initial' は最初のイベントから引き継がれる）こと。
    it('folds tool_call + tool_call_updates into single final-state event', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'Let me check'));
      engine.ingest({
        ...makeToolCall(2, 'tc1', 'running', { title: 'Read file' }),
        _meta: { serverTimestamp: 100, source: 'initial' },
      });
      engine.ingest({
        ...makeToolCallUpdate(3, 'tc1', 'running', {
          content: 'reading...',
        }),
        _meta: { serverTimestamp: 150 },
      });
      engine.ingest({
        ...makeToolCallUpdate(4, 'tc1', 'done', {
          rawOutput: 'file contents',
        }),
        _meta: { serverTimestamp: 200 },
      });
      engine.ingest(makeTextChunk(5, 'Done'));
      engine.ingest(makeTurnComplete(6));

      const snap = engine.snapshot();
      // text("Let me check") + tool(tc1 final) + text("Done") + turn_complete
      // テキスト("Let me check") + ツール(tc1 の最終状態) + テキスト("Done") + turn_complete
      expect(snap.compactedTurns).toHaveLength(4);

      const toolEvent = snap.compactedTurns[1]!;
      const data = toolEvent.data as {
        update: {
          toolCallId: string;
          status: string;
          title: string;
          rawOutput: string;
        };
      };
      expect(data.update.toolCallId).toBe('tc1');
      expect(data.update.status).toBe('done');
      expect(data.update.title).toBe('Read file');
      expect(data.update.rawOutput).toBe('file contents');
      expect(toolEvent.id).toBe(4); // last update's id （最後の更新の id）
      expect(toolEvent._meta).toEqual({
        serverTimestamp: 200,
        source: 'initial',
      });
    });

    // 【補足】検証内容: 複数ツールが並行して更新されても、畳み込み後の順序は開始（tool_call）の順になること。
    it('preserves tool call order when multiple tools run', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeToolCall(1, 'tc1', 'running', { title: 'Tool A' }));
      engine.ingest(makeToolCall(2, 'tc2', 'running', { title: 'Tool B' }));
      engine.ingest(makeToolCallUpdate(3, 'tc1', 'done'));
      engine.ingest(makeToolCallUpdate(4, 'tc2', 'done'));
      engine.ingest(makeTurnComplete(5));

      const snap = engine.snapshot();
      const toolEvents = snap.compactedTurns.filter(
        (e) =>
          e.type === 'session_update' &&
          (e.data as { update?: { sessionUpdate?: string } })?.update
            ?.sessionUpdate === 'tool_call',
      );
      expect(toolEvents).toHaveLength(2);
      expect(
        (toolEvents[0]!.data as { update: { title: string } }).update.title,
      ).toBe('Tool A');
      expect(
        (toolEvents[1]!.data as { update: { title: string } }).update.title,
      ).toBe('Tool B');
    });
  });

  // 【補足】ツール呼び出しを挟んだテキストは、前後で別のテキストイベントに分かれること
  // （1 つに連結するとツールカードの前後関係が崩れる）を検証する。
  describe('text segmentation across tool calls', () => {
    it('preserves separate text segments before and after tool calls', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'Before'));
      engine.ingest(makeTextChunk(2, ' tool'));
      engine.ingest(makeToolCall(3, 'tc1', 'running'));
      engine.ingest(makeToolCallUpdate(4, 'tc1', 'done'));
      engine.ingest(makeTextChunk(5, 'After'));
      engine.ingest(makeTextChunk(6, ' tool'));
      engine.ingest(makeTurnComplete(7));

      const texts = extractTexts(engine.snapshot().compactedTurns);
      expect(texts).toEqual(['Before tool', 'After tool']);
    });
  });

  // 【補足】一時的なイベント（接続ごとの通知など、再生しても意味がないもの）を保存しないことを検証する。
  describe('transient event filtering', () => {
    // 【補足】slow_client_warning（遅いクライアントへの警告）や replay_complete（リプレイ完了通知）は
    // 特定の接続向けの信号なので、リプレイログに残してはいけない。
    it('drops transient events (slow_client_warning, replay_complete, etc.)', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'Hello'));
      engine.ingest({
        v: 1,
        type: 'slow_client_warning',
        data: { queueSize: 200 },
      });
      engine.ingest({
        id: 2,
        v: 1,
        type: 'replay_complete',
        data: { replayedCount: 5 },
      });
      engine.ingest(makeTurnComplete(3));

      const snap = engine.snapshot();
      expect(snap.compactedTurns).toHaveLength(2); // text + turn_complete （テキスト + turn_complete）
      expect(snap.liveJournal).toHaveLength(0);
    });

    // 【補足】検証内容: history_truncated マーカーは snapshot() 時にエンジン自身が付けるものなので、
    // 外から ingest() / seed() で入ってきたマーカーは保存しないこと（古いマーカーが重複・残留しないため）。
    it('does not persist history_truncated markers through ingest or seed', () => {
      const marker: BridgeEvent = {
        v: 1,
        type: 'history_truncated',
        data: {
          reason: 'replay_window_exceeded',
          truncatedEvents: 2,
          retainedEvents: 1,
          maxBytes: 128,
          fullTranscriptAvailable: true,
        },
      };
      const engine = new TurnBoundaryCompactionEngine();

      engine.ingest(marker);
      engine.ingest(makeTextChunk(1, 'Hello'));
      engine.ingest(makeTurnComplete(2));

      expect(engine.snapshot().compactedTurns.map((e) => e.type)).toEqual([
        'session_update',
        'turn_complete',
      ]);

      const seeded = new TurnBoundaryCompactionEngine();
      seeded.seed({
        compactedTurns: [
          marker,
          makeTextChunk(1, 'Loaded'),
          makeTurnComplete(2),
        ],
        lastEventId: 2,
      });

      expect(seeded.snapshot().compactedTurns.map((e) => e.type)).toEqual([
        'session_update',
        'turn_complete',
      ]);
    });
  });

  // 【補足】リプレイウィンドウ（compactedTurns）のバイト上限 maxReplayBytes の検証。
  // 上限を超えたら古いセグメント（完了ターン）から捨て、先頭に history_truncated マーカーを付ける。
  // クライアントはマーカーを見て、必要なら永続化トランスクリプトから過去分を取得する。
  describe('bounded replay window', () => {
    // 【補足】検証内容: 512 バイト上限に 600 文字超のターンを 3 つ入れると、最新ターンだけが残り、
    // マーカーには捨てたイベント数 4（2 ターン × テキスト + turn_complete）などが記録されること。
    it('drops oldest completed live turn segments when max replay bytes is exceeded', () => {
      const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 512 });

      engine.ingest(makeTextChunk(1, `first-${'x'.repeat(600)}`));
      engine.ingest(makeTurnComplete(2));
      engine.ingest(makeTextChunk(3, `second-${'y'.repeat(600)}`));
      engine.ingest(makeTurnComplete(4));
      engine.ingest(makeTextChunk(5, `third-${'z'.repeat(600)}`));
      engine.ingest(makeTurnComplete(6));

      const snap = engine.snapshot();
      expect(snap.compactedTurns[0]?.type).toBe('history_truncated');
      expect(extractTexts(snap.compactedTurns)).toEqual([
        `third-${'z'.repeat(600)}`,
      ]);
      expect(snap.compactedTurns.at(-1)?.id).toBe(6);
      expect(snap.liveJournal).toHaveLength(0);

      expect(snap.compactedTurns[0]?.data).toMatchObject({
        reason: 'replay_window_exceeded',
        truncatedEvents: 4,
        truncatedTurns: 2,
        retainedEvents: 2,
        maxBytes: 512,
        fullTranscriptAvailable: true,
      });
    });

    // 【補足】検証内容: MCP App（rawOutput.type === 'mcp_app'、HTML で描画する UI）を含むターンが
    // 上限を超えた場合、ターンごと捨てるのではなく、古い App から html を空にして（fallbackText は残す）
    // サイズを減らす「劣化（degrade）」が先に行われること。
    it('degrades retained App html oldest-first instead of evicting the App turn', () => {
      const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 1000 });

      engine.ingest(
        makeToolCallUpdate(1, 'app-1', 'completed', {
          rawOutput: {
            type: 'mcp_app',
            html: 'x'.repeat(400),
            fallbackText: 'first chart',
          },
        }),
      );
      engine.ingest(makeTurnComplete(2));
      engine.ingest(
        makeToolCallUpdate(3, 'app-2', 'completed', {
          rawOutput: {
            type: 'mcp_app',
            html: 'y'.repeat(400),
            fallbackText: 'second chart',
          },
        }),
      );
      engine.ingest(makeTurnComplete(4));

      const snap = engine.snapshot();
      const appOutputs = snap.compactedTurns
        .filter(
          (event) =>
            (event.data as { update?: { rawOutput?: { type?: string } } })
              ?.update?.rawOutput?.type === 'mcp_app',
        )
        .map(
          (event) =>
            (
              event.data as {
                update: { rawOutput: { html: string; fallbackText: string } };
              }
            ).update.rawOutput,
        );
      // Both App turns stay in the window — the oldest loses only its
      // html. Pre-degrade, the first turn was evicted outright and the
      // oversized second turn followed it on the next segment.
      //
      // 日本語
      // 両方の App ターンがウィンドウに残り、古い方は html だけを失う。劣化処理の導入前は、
      // 最初のターンが丸ごと捨てられ、次のセグメントで大きすぎる 2 番目のターンもそれに続いて捨てられていた。
      expect(appOutputs).toEqual([
        { type: 'mcp_app', html: '', fallbackText: 'first chart' },
        {
          type: 'mcp_app',
          html: 'y'.repeat(400),
          fallbackText: 'second chart',
        },
      ]);
      expect(
        snap.compactedTurns.some((event) => event.type === 'history_truncated'),
      ).toBe(false);
    });

    // 【補足】検証内容: 古いテキストターンを捨てれば収まる場合は、最新 App の html は劣化させずに残すこと。
    it('preserves the newest App when evicting older text makes it fit', () => {
      const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 1000 });
      engine.ingest(makeTextChunk(1, 'x'.repeat(800)));
      engine.ingest(makeTurnComplete(2));
      engine.ingest(
        makeToolCallUpdate(3, 'app', 'completed', {
          rawOutput: {
            type: 'mcp_app',
            html: 'y'.repeat(400),
            fallbackText: 'chart',
          },
        }),
      );
      engine.ingest(makeTurnComplete(4));
      const events = engine.snapshot().compactedTurns;
      expect(events.some((event) => event.type === 'history_truncated')).toBe(
        true,
      );
      expect(events.find((event) => event.id === 3)).toHaveProperty(
        'data.update.rawOutput.html',
        'y'.repeat(400),
      );
    });

    // 【補足】検証内容: 1 ターンだけで上限を超えても、最新ターンは必ず残し（空のリプレイにしない）、
    // 何も捨てていないのでマーカーも付けないこと。
    it('retains the newest oversized live turn without a truncation marker', () => {
      const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 128 });

      engine.ingest(makeTextChunk(1, `oversized-${'x'.repeat(600)}`));
      engine.ingest(makeTurnComplete(2));

      const snap = engine.snapshot();
      expect(snap.compactedTurns[0]?.type).not.toBe('history_truncated');
      expect(extractTexts(snap.compactedTurns)).toEqual([
        `oversized-${'x'.repeat(600)}`,
      ]);
      expect(snap.compactedTurns.at(-1)?.id).toBe(2);
    });

    // 【補足】検証内容: 削除が起きると onReplayWindowEviction（診断用コールバック）に、捨てた件数・
    // セグメント数・ターン数などが渡されること。vi.fn() は呼び出しを記録するモック関数。
    it('notifies the eviction diagnostic hook when replay is dropped', () => {
      const onReplayWindowEviction = vi.fn();
      const engine = new TurnBoundaryCompactionEngine({
        maxReplayBytes: 512,
        onReplayWindowEviction,
      });

      engine.ingest(makeTextChunk(1, `first-${'x'.repeat(600)}`));
      engine.ingest(makeTurnComplete(2));
      engine.ingest(makeTextChunk(3, `second-${'y'.repeat(600)}`));
      engine.ingest(makeTurnComplete(4));

      expect(onReplayWindowEviction).toHaveBeenCalledWith(
        expect.objectContaining({
          droppedEvents: 2,
          droppedSegments: 1,
          droppedTurns: 1,
          maxBytes: 512,
          retainedEvents: 2,
        }),
      );
    });

    // 【補足】検証内容: 診断コールバックが例外を投げても ingest() には伝播せず、削除とマーカー付与は
    // 通常どおり行われること（診断の失敗でリプレイ機能を壊さない）。
    it('keeps replay working when the eviction diagnostic hook throws', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxReplayBytes: 512,
        onReplayWindowEviction: () => {
          throw new Error('diagnostic failed');
        },
      });

      expect(() => {
        engine.ingest(makeTextChunk(1, `first-${'x'.repeat(600)}`));
        engine.ingest(makeTurnComplete(2));
        engine.ingest(makeTextChunk(3, `second-${'y'.repeat(600)}`));
        engine.ingest(makeTurnComplete(4));
      }).not.toThrow();

      const snap = engine.snapshot();
      expect(snap.compactedTurns[0]?.type).toBe('history_truncated');
      expect(extractTexts(snap.compactedTurns)).toEqual([
        `second-${'y'.repeat(600)}`,
      ]);
    });
  });

  // 【補足】「最新のみ有効」なイベント: available_commands_update は状態の全量を毎回送るので、
  // 1 ターン内では最後の 1 件だけ残せば十分。
  describe('latest-wins events', () => {
    it('keeps only the most recent available_commands_update per turn', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeAvailableCommandsUpdate(1));
      engine.ingest(makeAvailableCommandsUpdate(2));
      engine.ingest(makeAvailableCommandsUpdate(3));
      engine.ingest(makeTurnComplete(4));

      const snap = engine.snapshot();
      const cmdUpdates = snap.compactedTurns.filter(
        (e) =>
          (e.data as { update?: { sessionUpdate?: string } })?.update
            ?.sessionUpdate === 'available_commands_update',
      );
      expect(cmdUpdates).toHaveLength(1);
      expect(cmdUpdates[0]!.id).toBe(3);
    });
  });

  // 【補足】許可要求/解決イベントや model_switched は畳み込まずにそのまま残すことを検証する
  // （再接続したクライアントが許可ダイアログの経緯やモデル変更を再現できるように）。
  describe('permission events', () => {
    it('preserves permission_request and permission_resolved', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'I need permission'));
      engine.ingest(makePermissionRequest(2, 'perm-1'));
      engine.ingest(makePermissionResolved(3, 'perm-1'));
      engine.ingest(makeTextChunk(4, 'Done'));
      engine.ingest(makeTurnComplete(5));

      const snap = engine.snapshot();
      const permEvents = snap.compactedTurns.filter(
        (e) =>
          e.type === 'permission_request' || e.type === 'permission_resolved',
      );
      expect(permEvents).toHaveLength(2);
    });
  });

  // 【補足】model_switched（モデル切り替え通知）も畳み込み後にそのまま残ることを検証する。
  describe('model_switched events', () => {
    it('preserves model_switched events', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeModelSwitched(1, 'opus-4'));
      engine.ingest(makeTextChunk(2, 'Response'));
      engine.ingest(makeTurnComplete(3));

      const snap = engine.snapshot();
      const modelEvents = snap.compactedTurns.filter(
        (e) => e.type === 'model_switched',
      );
      expect(modelEvents).toHaveLength(1);
      expect((modelEvents[0]!.data as { modelId: string }).modelId).toBe(
        'opus-4',
      );
    });
  });

  // 【補足】liveJournal（実行中ターンのジャーナル）の検証。ターン完了前に再接続したクライアントへ
  // 返すイベント列で、互換性のある連続チャンクだけを上限付きでまとめ、それ以外は元の区切りを保つ。
  // backgroundTurn はバックグラウンドタスク（シェル等）の通知ターンを表すメタデータの例。
  // `as const` でリテラル型・readonly として固定している。
  describe('liveJournal (incomplete turn)', () => {
    const backgroundTurn = {
      turnId: 'background-a',
      taskId: 'task-a',
      kind: 'shell',
      sourceTurnId: 'source-a',
      startedAt: 1000,
    } as const;

    // 【補足】検証内容: ターン完了前でも、連続した思考チャンク・テキストチャンクはそれぞれ
    // 1 エントリにまとめられ（id は最後のチャンクのもの）、compactedTurns はまだ空であること。
    it('merges consecutive text chunks for live replay', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeThoughtChunk(1, 'Let me '));
      engine.ingest(makeThoughtChunk(2, 'think'));
      engine.ingest(makeTextChunk(3, 'The '));
      engine.ingest(makeTextChunk(4, 'answer'));

      const snap = engine.snapshot();
      expect(snap.compactedTurns).toHaveLength(0);
      expect(snap.liveJournal).toHaveLength(2);
      expect(extractTexts(snap.liveJournal)).toEqual([
        'Let me think',
        'The answer',
      ]);
      expect(snap.liveJournal.map((event) => event.id)).toEqual([2, 4]);
      expect(snap.lastEventId).toBe(4);
    });

    // 【補足】検証内容: 同一の backgroundTurn メタデータを持つチャンクは、full / summary の
    // ライブジャーナルと、ターン完了後の compactedTurns のいずれでも 1 イベントにマージされ、
    // マージ後も backgroundTurn が保持されること。snapshot('summary') は要約射影のジャーナルを返す。
    it.each([
      ['message', makeTextChunk],
      ['thought', makeThoughtChunk],
    ])(
      'merges background-turn %s chunks in full, summary, and compacted replay',
      (_kind, makeChunk) => {
        const engine = new TurnBoundaryCompactionEngine();
        for (const [id, text] of ['first ', 'second ', 'third'].entries()) {
          engine.ingest(
            withIdentity(makeChunk(id + 1, text), { backgroundTurn }),
          );
        }

        const expectMerged = (events: BridgeEvent[]) => {
          expect(events).toHaveLength(1);
          expect(extractTexts(events)).toEqual(['first second third']);
          expect(events[0]?.id).toBe(3);
          expect(events[0]).toMatchObject({
            data: { update: { _meta: { backgroundTurn } } },
          });
        };
        expectMerged(engine.snapshot().liveJournal);
        expectMerged(engine.snapshot('summary').liveJournal);

        engine.ingest(makeTurnComplete(4));
        const terminal = engine.snapshot();
        expect(terminal.compactedTurns.map((event) => event.type)).toEqual([
          'session_update',
          'turn_complete',
        ]);
        expectMerged(
          terminal.compactedTurns.filter(
            (event) => event.type === 'session_update',
          ),
        );
        expect(terminal.liveJournal).toEqual([]);
      },
    );

    // 【補足】検証内容: backgroundTurn の記述子（descriptor）が少しでも異なる（片方にだけあるフィールド、
    // taskId / kind / startedAt の違いなど）チャンク同士はマージせず、元のイベントのまま残すこと。
    // マージすると一方のメタデータが失われ、どのバックグラウンドターンの出力か判別できなくなる。
    // テスト名の `$name` は it.each にオブジェクトを渡したときのプロパティ参照プレースホルダー。
    it.each([
      {
        name: 'first-chunk-only toolUseId',
        firstTurn: { ...backgroundTurn, toolUseId: 'tool-1' },
        secondTurn: backgroundTurn,
      },
      {
        name: 'same turnId with different taskId',
        firstTurn: backgroundTurn,
        secondTurn: { ...backgroundTurn, taskId: 'task-b' },
      },
      {
        name: 'same turnId with different kind',
        firstTurn: backgroundTurn,
        secondTurn: { ...backgroundTurn, kind: 'agent' },
      },
      {
        name: 'same turnId with different startedAt',
        firstTurn: backgroundTurn,
        secondTurn: { ...backgroundTurn, startedAt: 1001 },
      },
      {
        name: 'first-chunk-only sourceTurnId',
        firstTurn: backgroundTurn,
        secondTurn: {
          turnId: 'background-a',
          taskId: 'task-a',
          kind: 'shell',
          startedAt: 1000,
        },
      },
      {
        name: 'first-chunk-only label',
        firstTurn: { ...backgroundTurn, label: 'Background task' },
        secondTurn: backgroundTurn,
      },
    ])(
      'keeps background-turn descriptor changes discrete in full and summary replay: $name',
      ({ firstTurn, secondTurn }) => {
        const first = withIdentity(makeTextChunk(1, 'first'), {
          backgroundTurn: firstTurn,
        });
        const second = withIdentity(makeTextChunk(2, 'second'), {
          backgroundTurn: secondTurn,
        });
        const engine = new TurnBoundaryCompactionEngine();
        engine.ingest(first);
        engine.ingest(second);

        for (const mode of ['full', 'summary'] as const) {
          const snapshot = engine.snapshot(mode);
          expect(snapshot.liveJournal).toEqual([first, second]);
          expect(extractTexts(snapshot.liveJournal)).toEqual([
            'first',
            'second',
          ]);
          expect(
            snapshot.liveJournal.map(
              (event) =>
                (
                  event.data as {
                    update: {
                      _meta: { backgroundTurn: Record<string, unknown> };
                    };
                  }
                ).update._meta.backgroundTurn,
            ),
          ).toEqual([firstTurn, secondTurn]);
          expect(snapshot.lastEventId).toBe(2);
        }
      },
    );

    // 【補足】検証内容: ライブジャーナルでもツール呼び出しを挟んだテキストは連結しないこと。
    it('preserves tool boundaries in live replay', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'Before'));
      engine.ingest(makeToolCall(2, 'tc1', 'running'));
      engine.ingest(makeTextChunk(3, 'After'));

      const snap = engine.snapshot();
      expect(snap.liveJournal).toHaveLength(3);
      expect(extractTexts(snap.liveJournal)).toEqual(['Before', 'After']);
      expect(snap.liveJournal.map((event) => event.id)).toEqual([1, 2, 3]);
    });

    // 【補足】検証内容: 出所・帰属（親ツール、レコード ID、バックグラウンドターン、プロンプト、
    // 送信元クライアント、セッション）のいずれかが異なる連続チャンクは、マージされないこと。
    it.each([
      {
        name: 'parentToolCallId',
        first: { parentToolCallId: 'tool-a', subagentType: 'explore' },
        second: { parentToolCallId: 'tool-b', subagentType: 'explore' },
      },
      {
        name: 'sourceRecordIds',
        first: { sourceRecordIds: ['record-a'] },
        second: { sourceRecordIds: ['record-b'] },
      },
      {
        name: 'backgroundTurn',
        first: { backgroundTurn },
        second: {
          backgroundTurn: { ...backgroundTurn, turnId: 'background-b' },
        },
      },
      {
        name: 'promptId',
        first: { promptId: 'prompt-a' },
        second: { promptId: 'prompt-b' },
      },
      {
        name: 'originatorClientId',
        first: { originatorClientId: 'client-a' },
        second: { originatorClientId: 'client-b' },
      },
      {
        name: 'sessionId',
        first: { sessionId: 'session-a' },
        second: { sessionId: 'session-b' },
      },
    ])('does not merge across $name boundaries', ({ first, second }) => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(withIdentity(makeTextChunk(1, 'first'), first));
      engine.ingest(withIdentity(makeTextChunk(2, 'second'), second));

      const snap = engine.snapshot();
      expect(snap.liveJournal).toHaveLength(2);
      expect(extractTexts(snap.liveJournal)).toEqual(['first', 'second']);
      expect(snap.liveJournal.map((event) => event.id)).toEqual([1, 2]);
      expect(snap.liveJournal[0]).toMatchObject(
        withIdentity(makeTextChunk(1, 'first'), first),
      );
      expect(snap.liveJournal[1]).toMatchObject(
        withIdentity(makeTextChunk(2, 'second'), second),
      );
    });

    // 【補足】検証内容: 上の逆。同じ値の帰属情報を共有する連続チャンクは、通常どおりマージされること
    // （帰属情報があるだけでマージを諦めてしまわないことの確認）。
    it.each([
      {
        name: 'parentToolCallId',
        identity: { parentToolCallId: 'tool-a', subagentType: 'explore' },
      },
      {
        name: 'sourceRecordIds',
        identity: { sourceRecordIds: ['record-a'] },
      },
      { name: 'promptId', identity: { promptId: 'prompt-a' } },
      {
        name: 'originatorClientId',
        identity: { originatorClientId: 'client-a' },
      },
      { name: 'sessionId', identity: { sessionId: 'session-a' } },
    ])('merges consecutive chunks sharing a defined $name', ({ identity }) => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(withIdentity(makeTextChunk(1, 'first'), identity));
      engine.ingest(withIdentity(makeTextChunk(2, 'second'), identity));

      const snap = engine.snapshot();
      expect(snap.liveJournal).toHaveLength(1);
      expect(extractTexts(snap.liveJournal)).toEqual(['firstsecond']);
      expect(snap.liveJournal.map((event) => event.id)).toEqual([2]);
    });

    // 【補足】検証内容: _meta.agent がオブジェクト（エージェント名・深さ・種類）の場合は、
    // 同一であればマージ対象になること。次のテストは、agent が文字列など想定外の形ならマージしないこと。
    it('merges consecutive subagent chunks carrying the agent identity stamp', () => {
      const identity = {
        parentToolCallId: 'tool-a',
        subagentType: 'explore',
        agent: { agentName: '/root/explore', depth: 1, kind: 'subagent' },
      };
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(withIdentity(makeTextChunk(1, 'first'), identity));
      engine.ingest(withIdentity(makeTextChunk(2, 'second'), identity));

      const snap = engine.snapshot();
      expect(snap.liveJournal).toHaveLength(1);
      expect(extractTexts(snap.liveJournal)).toEqual(['firstsecond']);
      expect(snap.liveJournal.map((event) => event.id)).toEqual([2]);
    });

    it('keeps chunks discrete when the agent stamp is not a record', () => {
      const identity = {
        parentToolCallId: 'tool-a',
        subagentType: 'explore',
        agent: 'explore',
      };
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(withIdentity(makeTextChunk(1, 'first'), identity));
      engine.ingest(withIdentity(makeTextChunk(2, 'second'), identity));

      const snap = engine.snapshot();
      expect(snap.liveJournal).toHaveLength(2);
      expect(extractTexts(snap.liveJournal)).toEqual(['first', 'second']);
      expect(snap.liveJournal.map((event) => event.id)).toEqual([1, 2]);
    });

    // 【補足】検証内容: 必須フィールドが欠けた不正な backgroundTurn（bridgeTypes.ts の
    // parseBackgroundNotificationTurn() で解釈できないもの）を持つチャンクは、マージせず元のまま残すこと。
    it('keeps chunks with invalid backgroundTurn metadata discrete', () => {
      const engine = new TurnBoundaryCompactionEngine();
      const invalidBackgroundTurn = { turnId: 'background-a' };
      const first = withIdentity(makeThoughtChunk(1, 'first'), {
        backgroundTurn: invalidBackgroundTurn,
      });
      const second = withIdentity(makeThoughtChunk(2, 'second'), {
        backgroundTurn: invalidBackgroundTurn,
      });
      engine.ingest(first);
      engine.ingest(second);

      expect(engine.snapshot().liveJournal).toEqual([first, second]);
      expect(engine.snapshot('summary').liveJournal).toEqual([first, second]);
    });

    // 【補足】検証内容: エンジンが知らない追加フィールド（extension）を持つ backgroundTurn は、
    // マージで再構築すると失われるため、マージせずに元のまま残すこと。
    it('keeps chunks with unmodeled backgroundTurn fields discrete', () => {
      const engine = new TurnBoundaryCompactionEngine();
      const first = withIdentity(makeTextChunk(1, 'first'), {
        backgroundTurn: { ...backgroundTurn, extension: 'retain-me' },
      });
      const second = withIdentity(makeTextChunk(2, 'second'), {
        backgroundTurn,
      });
      engine.ingest(first);
      engine.ingest(second);

      expect(engine.snapshot().liveJournal).toEqual([first, second]);
      expect(engine.snapshot('summary').liveJournal).toEqual([first, second]);
    });

    // 【補足】検証内容: todo_stop_guard の個別メッセージは、通常テキストの前後どちらに来ても
    // ライブジャーナル上でマージされず、_meta（attempt 等）がそのまま残ること。
    it.each([
      [
        'ordinary then guard',
        makeTextChunk(1, 'ordinary'),
        makeDiscreteTextChunk(2, 'guard', 1),
      ],
      [
        'guard then ordinary',
        makeDiscreteTextChunk(1, 'guard', 1),
        makeTextChunk(2, 'ordinary'),
      ],
    ])('keeps todo-stop-guard text discrete: %s', (_name, first, second) => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(first);
      engine.ingest(second);

      const snap = engine.snapshot();
      expect(snap.liveJournal).toHaveLength(2);
      expect(snap.liveJournal.map((event) => event.id)).toEqual([1, 2]);
      expect(
        snap.liveJournal.map(
          (event) =>
            (event.data as { update: { content: { text: string } } }).update
              .content.text,
        ),
      ).toEqual(
        [first, second].map(
          (event) =>
            (event.data as { update: { content: { text: string } } }).update
              .content.text,
        ),
      );
      const guard = snap.liveJournal.find(
        (event) =>
          (event.data as { update: { _meta?: { source?: string } } }).update
            ._meta?.source === 'todo_stop_guard',
      );
      expect(
        (guard?.data as { update: { _meta: Record<string, unknown> } }).update
          ._meta,
      ).toMatchObject({
        source: 'todo_stop_guard',
        qwenDiscreteMessage: true,
        attempt: 1,
        maxAttempts: 2,
      });
    });

    it.each([
      ['message', makeTextChunk],
      ['thought', makeThoughtChunk],
    ] as const)(
      // 【補足】検証内容: バックグラウンドタスク通知などの汎用個別メッセージ（テキスト/思考）が
      // ライブジャーナル上でも別々のエントリのまま残ること。
      'keeps generic discrete %s chunks separate in live replay',
      (_name, makeChunk) => {
        const makeBackgroundMessage = (
          id: number,
          text: string,
          taskId: string,
        ): BridgeEvent => {
          const event = makeChunk(id, text);
          (event.data as { update: Record<string, unknown> }).update['_meta'] =
            {
              qwenDiscreteMessage: true,
              backgroundTask: { taskId },
            };
          return event;
        };
        const first = makeBackgroundMessage(1, 'first', 'task-a');
        const second = makeBackgroundMessage(2, 'second', 'task-b');
        const engine = new TurnBoundaryCompactionEngine();
        engine.ingest(first);
        engine.ingest(second);

        const live = engine.snapshot().liveJournal;
        expect(live).toHaveLength(2);
        expect(extractTexts(live)).toEqual(['first', 'second']);
        expect(
          live.map(
            (event) =>
              (
                event.data as {
                  update: { _meta: { backgroundTask: { taskId: string } } };
                }
              ).update._meta.backgroundTask.taskId,
          ),
        ).toEqual(['task-a', 'task-b']);
      },
    );

    // 【補足】検証内容: イベント外枠（envelope）の _meta に serverTimestamp 以外の意味を持つ
    // キー（semantic）があるチャンクは、前後とマージせず境界を保つこと。
    // serverTimestamp だけならマージしても情報を失わないが、それ以外のキーは失われるため。
    it('preserves semantic envelope metadata event boundaries', () => {
      const withEnvelopeMeta = (
        event: BridgeEvent,
        meta: Record<string, unknown>,
      ): BridgeEvent => ({ ...event, _meta: meta });
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(
        withEnvelopeMeta(makeTextChunk(1, 'before'), { serverTimestamp: 1 }),
      );
      engine.ingest(
        withEnvelopeMeta(makeTextChunk(2, 'middle'), {
          serverTimestamp: 2,
          semantic: { kind: 'middle' },
        }),
      );
      engine.ingest(
        withEnvelopeMeta(makeTextChunk(3, 'after'), { serverTimestamp: 3 }),
      );

      const live = engine.snapshot().liveJournal;
      expect(live).toHaveLength(3);
      expect(live.map((event) => event.id)).toEqual([1, 2, 3]);
      expect(live[1]?._meta).toEqual({
        serverTimestamp: 2,
        semantic: { kind: 'middle' },
      });
    });

    // 【補足】検証内容: update._meta に usage（トークン使用量）や source: 'slash_command' などの
    // 意味のあるメタデータを持つチャンクは、マージされずに独立して残ること。
    it('preserves semantic metadata event boundaries', () => {
      const withMeta = (
        event: BridgeEvent,
        meta: Record<string, unknown>,
      ): BridgeEvent => {
        (event.data as { update: Record<string, unknown> }).update['_meta'] =
          meta;
        return event;
      };
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'before'));
      engine.ingest(
        withMeta(makeTextChunk(2, ''), { usage: { totalTokens: 3 } }),
      );
      engine.ingest(
        withMeta(makeTextChunk(3, 'command'), { source: 'slash_command' }),
      );
      engine.ingest(makeTextChunk(4, 'after'));

      const live = engine.snapshot().liveJournal;
      expect(live).toHaveLength(4);
      expect(live.map((event) => event.id)).toEqual([1, 2, 3, 4]);
      expect(
        live.map(
          (event) =>
            (event.data as { update: { content: { text: string } } }).update
              .content.text,
        ),
      ).toEqual(['before', '', 'command', 'after']);
      expect(
        (live[1]!.data as { update: { _meta: Record<string, unknown> } }).update
          ._meta,
      ).toEqual({ usage: { totalTokens: 3 } });
      expect(
        (live[2]!.data as { update: { _meta: Record<string, unknown> } }).update
          ._meta,
      ).toEqual({ source: 'slash_command' });
    });

    it.each([
      [
        'an unmodeled update key',
        (event: BridgeEvent) => {
          (event.data as { update: Record<string, unknown> }).update[
            'annotations'
          ] = [];
          return event;
        },
      ],
      [
        'an unmodeled data key',
        (event: BridgeEvent) => {
          (event.data as Record<string, unknown>)['attachments'] = [];
          return event;
        },
      ],
    ] as const)(
      // 【補足】検証内容: エンジンがモデル化していない（マージ時に再構築できない）キーを
      // update や data に持つチャンクは、情報を落とさないようにマージ対象から外すこと。
      'keeps text chunks carrying %s out of merged live entries',
      (_name, decorate) => {
        const engine = new TurnBoundaryCompactionEngine();
        engine.ingest(makeTextChunk(1, 'first'));
        engine.ingest(decorate(makeTextChunk(2, 'second')));
        engine.ingest(makeTextChunk(3, 'third'));

        const live = engine.snapshot().liveJournal;
        expect(live).toHaveLength(3);
        expect(extractTexts(live)).toEqual(['first', 'second', 'third']);
        expect(live.map((event) => event.id)).toEqual([1, 2, 3]);
      },
    );

    it('keeps ACP TextContent annotations and _meta out of merged live entries', () => {
      // ACP TextContent permits `annotations` and `_meta` beside
      // `type`/`text`; the merged-entry rebuild models only `{ type,
      // text }`, so such chunks must replay exactly as SSE delivered them.
      //
      // 日本語
      // ACP の TextContent は `type`/`text` の横に `annotations` と `_meta` を持てる。
      // マージ済みエントリの再構築は `{ type, text }` しか扱わないので、そうしたチャンクは
      // SSE で配信されたとおりの形でそのままリプレイしなければならない。
      const withContentFields = (event: BridgeEvent): BridgeEvent => {
        const content = (
          event.data as { update: { content: Record<string, unknown> } }
        ).update.content;
        content['annotations'] = { audience: ['assistant'] };
        content['_meta'] = { vendor: 'keep' };
        return event;
      };
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'first'));
      engine.ingest(withContentFields(makeTextChunk(2, 'hello')));
      engine.ingest(makeTextChunk(3, 'third'));

      const live = engine.snapshot().liveJournal;
      expect(live).toHaveLength(3);
      expect(extractTexts(live)).toEqual(['first', 'hello', 'third']);
      expect(live.map((event) => event.id)).toEqual([1, 2, 3]);
      expect(
        (live[1]!.data as { update: { content: unknown } }).update.content,
      ).toEqual({
        type: 'text',
        text: 'hello',
        annotations: { audience: ['assistant'] },
        _meta: { vendor: 'keep' },
      });
    });

    // 【補足】検証内容: parentToolCallId が空文字列の場合は「親なし」として扱われ（抽出処理が無視する）、
    // 通常どおりライブジャーナルでも畳み込み後でもマージされること。
    it('merges live chunks whose empty-string parentToolCallId the extractor ignores', () => {
      const withEmptyParent = (event: BridgeEvent): BridgeEvent => {
        (event.data as { update: Record<string, unknown> }).update['_meta'] = {
          parentToolCallId: '',
        };
        return event;
      };
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(withEmptyParent(makeTextChunk(1, 'first')));
      engine.ingest(withEmptyParent(makeTextChunk(2, 'second')));

      const live = engine.snapshot().liveJournal;
      expect(live).toHaveLength(1);
      expect(extractTexts(live)).toEqual(['firstsecond']);

      engine.ingest(makeTurnComplete(3));
      expect(extractTexts(engine.snapshot().compactedTurns)).toEqual([
        'firstsecond',
      ]);
    });

    it('merges live subagent chunks carrying the producer-stamped meta pair', () => {
      // SubAgentTracker stamps streamed subagent fragments with both keys.
      // SubAgentTracker は、ストリーミングされるサブエージェントの断片に両方のキー
      // （parentToolCallId と subagentType）を付ける。
      // 【補足】実運用で必ず付くこのペアがマージを妨げないこと、マージ後も _meta が残ることを検証する。
      const withSubagentMeta = (event: BridgeEvent): BridgeEvent => {
        (event.data as { update: Record<string, unknown> }).update['_meta'] = {
          parentToolCallId: 'tool-a',
          subagentType: 'explore',
        };
        return event;
      };
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(withSubagentMeta(makeTextChunk(1, 'first')));
      engine.ingest(withSubagentMeta(makeTextChunk(2, 'second')));

      const live = engine.snapshot().liveJournal;
      expect(live).toHaveLength(1);
      expect(extractTexts(live)).toEqual(['firstsecond']);
      expect(
        (live[0]!.data as { update: { _meta?: Record<string, unknown> } })
          .update._meta,
      ).toEqual({ parentToolCallId: 'tool-a', subagentType: 'explore' });

      engine.ingest(makeTurnComplete(3));
      const compacted = engine.snapshot().compactedTurns;
      expect(extractTexts(compacted)).toEqual(['firstsecond']);
      expect(
        (compacted[0]!.data as { update: { _meta?: Record<string, unknown> } })
          .update._meta,
      ).toEqual({ parentToolCallId: 'tool-a', subagentType: 'explore' });
    });

    // 【補足】検証内容: buildUpdateMeta が付ける timestamp / serverTimestamp や、
    // qwenTranscript.planToolCallId が異なっていても、sourceRecordIds が同じならマージされること
    // （これらは 1 チャンクごとに変わる値なのでマージを妨げてはならない）。
    it('merges chunks carrying buildUpdateMeta timestamp and plan shapes', () => {
      const withTranscriptMeta = (
        event: BridgeEvent,
        meta: Record<string, unknown>,
      ): BridgeEvent => {
        (event.data as { update: Record<string, unknown> }).update['_meta'] =
          meta;
        return event;
      };
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(
        withTranscriptMeta(makeTextChunk(1, 'first'), {
          timestamp: 1700000000000,
          qwenTranscript: {
            sourceRecordIds: ['record-a'],
            planToolCallId: 'plan-1',
          },
        }),
      );
      engine.ingest(
        withTranscriptMeta(makeTextChunk(2, 'second'), {
          timestamp: 1700000000001,
          serverTimestamp: 1700000000002,
          qwenTranscript: {
            sourceRecordIds: ['record-a'],
            planToolCallId: 'plan-2',
          },
        }),
      );

      const live = engine.snapshot().liveJournal;
      expect(live).toHaveLength(1);
      expect(extractTexts(live)).toEqual(['firstsecond']);
      expect(live.map((event) => event.id)).toEqual([2]);
    });

    // 【補足】検証内容: 途中で snapshot() を呼んでも、マージ中のエントリが確定（固定）されず、
    // 後続チャンクが同じエントリに追記されること。snapshot の頻度によって件数上限の削除結果が
    // 変わってしまうと、クライアントの接続タイミング次第でリプレイ内容が変わってしまう。
    it('does not let snapshot frequency change journal eviction', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 1,
      });
      engine.ingest(makeTextChunk(1, 'first'));
      expect(engine.snapshot().liveJournal).toHaveLength(1);
      engine.ingest(makeTextChunk(2, ' second'));

      const snap = engine.snapshot();
      expect(snap.liveJournal).toHaveLength(1);
      expect(extractTexts(snap.liveJournal)).toEqual(['first second']);
      expect(
        snap.liveJournal.find((event) => event.type === 'history_truncated'),
      ).toBeUndefined();
    });

    // 【補足】検証内容: ターン完了でライブジャーナルがクリアされ、次のターンのイベントだけが入ること。
    it('clears liveJournal on turn completion', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'Hello'));
      engine.ingest(makeTurnComplete(2));
      engine.ingest(makeTextChunk(3, 'New turn'));

      const snap = engine.snapshot();
      expect(snap.compactedTurns).toHaveLength(2);
      expect(snap.liveJournal).toHaveLength(1);
      expect(snap.liveJournal[0]!.id).toBe(3);
    });
  });

  // 【補足】ライブジャーナルの上限（maxJournalEvents: 件数、maxJournalBytes: バイト数）の検証。
  // DAEMON-009 は docs/design/2026-07-07-bounded-replay-snapshot-window.md で言及される改修
  // （既定 10,000 件 / 8 MiB、--max-journal-events / --max-journal-bytes で変更可）。
  // 上限超過時は古いエントリを丸ごと捨て、snapshot() で
  // 先頭に history_truncated マーカー（scope: 'live_journal'）を付ける。
  // full ジャーナルと summary ジャーナル（ネストしたサブエージェント更新などを除いた要約射影）は
  // 独立して上限管理される。
  describe('liveJournal caps (DAEMON-009)', () => {
    // 【補足】ライブジャーナル中の history_truncated マーカーを探すヘルパー。
    const markerOf = (snap: { liveJournal: BridgeEvent[] }) =>
      snap.liveJournal.find((e) => e.type === 'history_truncated');

    // 【補足】検証内容: サブエージェントの大量出力（ingest の第 2 引数で 1 MiB ずつと申告）で
    // full ジャーナルは上限を超えてマーカーが付くが、summary ジャーナルはネスト出力を含まないので
    // 親ツールの開始/完了（id 1, 101）だけが残りマーカーも付かないこと。
    // ターン完了後の compactedTurns は、ジャーナルではなく slots から畳み込むので全テキストが残る。
    it('keeps an independent summary journal without nested subagent updates', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
        maxJournalBytes: 512,
      });
      engine.ingest(makeToolCall(1, 'agent-1', 'running'));
      for (let i = 2; i <= 100; i++) {
        engine.ingest(
          makeTextChunkWithParent(i, `nested-${i}`, 'agent-1'),
          1024 * 1024,
        );
      }
      engine.ingest(makeToolCallUpdate(101, 'agent-1', 'completed'));

      const full = engine.snapshot();
      expect(markerOf(full)).toBeDefined();
      expect(full.lastEventId).toBe(101);

      const summary = engine.snapshot('summary');
      expect(markerOf(summary)).toBeUndefined();
      expect(summary.liveJournal.map((event) => event.id)).toEqual([1, 101]);
      expect(summary.lastEventId).toBe(101);

      engine.ingest(makeTurnComplete(102));
      expect(engine.snapshot('summary').liveJournal).toEqual([]);
      expect(extractTexts(engine.snapshot().compactedTurns).join('')).toBe(
        Array.from({ length: 99 }, (_, index) => `nested-${index + 2}`).join(
          '',
        ),
      );
    });

    // 【補足】検証内容: サブエージェント配下の usage（トークン使用量）フレームやネストした出力は、
    // summary ジャーナルに含まれないこと（要約表示には不要なため）。
    it('omits nested usage frames from the summary journal', () => {
      const engine = new TurnBoundaryCompactionEngine();
      const usage = makeTextChunkWithParent(1, '', 'agent-1');
      (
        usage.data as { update: { _meta: Record<string, unknown> } }
      ).update._meta['usage'] = { inputTokens: 10, outputTokens: 2 };
      engine.ingest(usage);
      engine.ingest(makeTextChunkWithParent(2, 'nested detail', 'agent-1'));

      expect(
        engine.snapshot('summary').liveJournal.map((event) => event.id),
      ).toEqual([]);
    });

    // 【補足】検証内容: 親ツール（agent-1）配下のサブツール更新が full ジャーナルの件数上限を
    // 押し上げて古いエントリが捨てられても、summary ジャーナルはそれらを除外しているので
    // ルートのツール開始/完了（id 1, 6）を失わず、マーカーも付かないこと。
    it('excludes parented tool frames from the summary journal under cap pressure', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
      });
      engine.ingest(makeToolCall(1, 'agent-1', 'pending'));
      for (let i = 2; i <= 5; i++) {
        engine.ingest(
          makeToolCallUpdate(i, `sub-tool-${i}`, 'in_progress', {
            _meta: { parentToolCallId: 'agent-1' },
          }),
        );
      }
      engine.ingest(makeToolCallUpdate(6, 'agent-1', 'completed'));

      const full = engine.snapshot();
      expect(markerOf(full)).toBeDefined();
      expect(
        full.liveJournal
          .filter((event) => event.type !== 'history_truncated')
          .map((event) => event.id),
      ).toEqual([5, 6]);

      const summary = engine.snapshot('summary');
      expect(markerOf(summary)).toBeUndefined();
      expect(summary.liveJournal.map((event) => event.id)).toEqual([1, 6]);
    });

    it('keeps self-parented tool frames in the summary journal like the UI normalizer', () => {
      // normalizeToolUpdate drops parentToolCallId === toolCallId, so the
      // main transcript renders such a frame as a ROOT tool block; the
      // summary journal must agree or a mid-turn refresh drops the block.
      //
      // 日本語
      // normalizeToolUpdate は parentToolCallId === toolCallId（自分自身が親）の値を捨てるので、
      // メインのトランスクリプトはそのようなフレームをルートのツールブロックとして描画する。
      // summary ジャーナルもそれに合わせないと、ターン途中の再読み込みでそのブロックが消えてしまう。
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(
        makeToolCall(1, 'self-tool', 'pending', {
          _meta: { parentToolCallId: 'self-tool' },
        }),
      );
      engine.ingest(
        makeToolCallUpdate(2, 'self-tool', 'completed', {
          _meta: { parentToolCallId: 'self-tool' },
        }),
      );

      expect(
        engine.snapshot('summary').liveJournal.map((event) => event.id),
      ).toEqual([1, 2]);
    });

    // 【補足】検証内容: マージ可能なテキストが 512 チャンク続いても、1 エントリあたり最大 256 チャンク
    // （compactionEngine.ts の LIVE_JOURNAL_TEXT_CHUNKS_PER_EVENT）でまとめるので 2 エントリに収まり、
    // 件数上限 3 を超えず、マーカーも付かず、テキストも欠けないこと。
    it('keeps a long compatible text stream below the event cap', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 3,
      });
      for (let i = 1; i <= 512; i++) {
        engine.ingest(makeTextChunk(i, `chunk-${i}`));
      }

      const snap = engine.snapshot();
      expect(markerOf(snap)).toBeUndefined();
      expect(snap.liveJournal).toHaveLength(2);
      expect(extractTexts(snap.liveJournal).join('')).toBe(
        Array.from({ length: 512 }, (_, index) => `chunk-${index + 1}`).join(
          '',
        ),
      );
      expect(snap.liveJournal.map((event) => event.id)).toEqual([256, 512]);
    });

    // 【補足】検証内容: マージできないユーザーメッセージ 5 件で件数上限 3 を超えると、古い 2 件が捨てられ、
    // 先頭にマーカー（捨てた件数・残した件数・現在の上限値を含む）が付くこと。
    // maxBytes の 8 MiB は既定のバイト上限（DEFAULT_MAX_JOURNAL_BYTES）。
    it('drops the oldest non-mergeable entries past maxJournalEvents and prepends a marker', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 3,
      });
      for (let i = 1; i <= 5; i++) {
        engine.ingest(makeUserMessage(i, `message-${i}`));
      }

      const snap = engine.snapshot();
      expect(snap.liveJournal).toHaveLength(4);
      const marker = markerOf(snap);
      expect(marker?.data).toEqual({
        reason: 'replay_window_exceeded',
        scope: 'live_journal',
        truncatedEvents: 2,
        retainedEvents: 3,
        maxBytes: 8 * 1024 * 1024,
        maxEvents: 3,
        fullTranscriptAvailable: true,
      });
      expect(snap.liveJournal[0]).toBe(marker);
      expect(snap.liveJournal.slice(1).map((e) => e.id)).toEqual([3, 4, 5]);
    });

    // 【補足】検証内容: バイト上限を超えたら古いエントリを捨てるが、最新の 1 件は（単体で上限を
    // 超えていても）必ず残すこと。
    it('drops the oldest non-mergeable entries past maxJournalBytes but keeps at least one', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalBytes: 300,
      });
      engine.ingest(makeUserMessage(1, 'x'.repeat(200)));
      engine.ingest(makeUserMessage(2, 'y'.repeat(200)));

      const snap = engine.snapshot();
      const marker = markerOf(snap);
      expect(marker).toBeDefined();
      expect(
        (marker?.data as { truncatedEvents: number }).truncatedEvents,
      ).toBe(1);
      expect(snap.liveJournal.filter((e) => e.id !== undefined)).toHaveLength(
        1,
      );
      expect(snap.liveJournal.at(-1)?.id).toBe(2);
    });

    // 【補足】検証内容: マージするとバイト上限を超える場合は、既存エントリに連結せず新しいエントリを
    // 始めること（その結果、古い方が上限超過で捨てられる）。
    it('starts a new segment before a merged entry exceeds maxJournalBytes', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalBytes: 600,
      });
      engine.ingest(makeTextChunk(1, 'x'.repeat(400)));
      engine.ingest(makeTextChunk(2, 'y'.repeat(400)));

      const snap = engine.snapshot();
      expect(markerOf(snap)?.data).toMatchObject({
        truncatedEvents: 1,
        retainedEvents: 1,
      });
      expect(extractTexts(snap.liveJournal)).toEqual(['y'.repeat(400)]);
      expect(snap.liveJournal.at(-1)?.id).toBe(2);
    });

    // 【補足】検証内容: マーカーの truncatedEvents / retainedEvents は、まとめたエントリ数ではなく
    // 元の（生の）イベント数で数えること。256 チャンクを束ねたエントリを 1 つ捨てたら 256 と報告する。
    it('reports raw event counts when an aggregated segment is dropped', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
      });
      for (let i = 1; i <= 512; i++) {
        engine.ingest(makeTextChunk(i, 'x'));
      }
      engine.ingest(makeUserMessage(513, 'later'));

      const marker = markerOf(engine.snapshot());
      expect(marker?.data).toMatchObject({
        truncatedEvents: 256,
        retainedEvents: 257,
      });
    });

    // 【補足】検証内容: ジャーナルで古いエントリが捨てられても、ターンの畳み込み（slots から行う）は
    // 影響を受けず 'Hello world' が完全に残ること。ターン完了後はジャーナルもマーカーも消える。
    it('does not let journal truncation corrupt the compacted turn', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 1,
      });
      engine.ingest(makeTextChunk(1, 'Hello'));
      engine.ingest(makeTextChunk(2, ' world'));
      engine.ingest(makeUserMessage(3, 'later'));
      engine.ingest(makeTurnComplete(4));

      const snap = engine.snapshot();
      expect(extractTexts(snap.compactedTurns)).toContain('Hello world');
      expect(snap.liveJournal).toHaveLength(0);
      expect(markerOf(snap)).toBeUndefined();
    });

    // 【補足】検証内容: 上限内ならマーカーを付けないこと。
    it('emits no marker while the journal stays within its caps', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'H'));
      engine.ingest(makeTextChunk(2, 'i'));

      const snap = engine.snapshot();
      expect(markerOf(snap)).toBeUndefined();
      expect(snap.liveJournal).toHaveLength(1);
      expect(extractTexts(snap.liveJournal)).toEqual(['Hi']);
    });

    it('marker carries the last-seen recordId as a pagination anchor when the journal overflows', () => {
      // Regression coverage: a single long in-flight turn can push the
      // liveJournal past its caps with only streaming `session_update`s
      // (no recordId). The marker must still carry the recordId of the
      // most recent prior turn-boundary event so the client can anchor
      // transcript pagination at `beforeRecordId`.
      //
      // 日本語
      // 回帰テスト: 長い 1 つの実行中ターンが、recordId を持たないストリーミングの
      // `session_update` だけでライブジャーナルを上限超過させることがある。その場合でもマーカーは、
      // それ以前で最も新しいターン境界イベントの recordId を持っていなければならない。そうすれば
      // クライアントは `beforeRecordId` を起点にトランスクリプトのページング（さかのぼり取得）ができる。
      // 【補足】recordId は _meta['qwen.session.recordId'] に入っている永続化レコードの ID。
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 3,
      });
      const turnBounded: BridgeEvent = {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'prior-turn' },
            _meta: { 'qwen.session.recordId': 'record-anchor' },
          },
        },
      };
      engine.ingest(turnBounded);
      engine.ingest(makeUserMessage(2, 'a'));
      engine.ingest(makeUserMessage(3, 'b'));
      engine.ingest(makeUserMessage(4, 'c'));
      engine.ingest(makeUserMessage(5, 'd'));

      const snap = engine.snapshot();
      const marker = markerOf(snap);
      expect(marker).toBeDefined();
      expect(marker?.data).toMatchObject({
        reason: 'replay_window_exceeded',
        scope: 'live_journal',
        truncatedEvents: 2,
        retainedEvents: 3,
        recordId: 'record-anchor',
      });
    });

    // 【補足】検証内容: full のマーカーは最後に見た recordId（ネストした nested-record）を使うが、
    // summary のマーカーは summary に含まれないネストイベントの recordId を無視し、
    // ルートイベントの recordId（root-record）を使うこと。
    it('summary marker ignores recordIds from excluded nested events', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
      });
      const root = makeTextChunk(1, 'root');
      (root.data as { update: Record<string, unknown> }).update['_meta'] = {
        'qwen.session.recordId': 'root-record',
      };
      const nested = makeTextChunkWithParent(2, 'nested', 'agent-1');
      (
        nested.data as { update: { _meta: Record<string, unknown> } }
      ).update._meta['qwen.session.recordId'] = 'nested-record';
      engine.ingest(root);
      engine.ingest(nested);
      engine.ingest(makeUserMessage(3, 'a'));
      engine.ingest(makeUserMessage(4, 'b'));

      expect(markerOf(engine.snapshot())?.data).toMatchObject({
        recordId: 'nested-record',
      });
      expect(markerOf(engine.snapshot('summary'))?.data).toMatchObject({
        recordId: 'root-record',
      });
    });

    // 【補足】検証内容: seed() / seedReplayEvents() で復元した場合も、上と同じく full と summary で
    // 別々のアンカー recordId を導出すること。
    it.each(['seed', 'seedReplayEvents'] as const)(
      '%s derives the summary marker anchor from root events',
      (method) => {
        const engine = new TurnBoundaryCompactionEngine({
          maxJournalEvents: 2,
        });
        const root = makeTextChunk(1, 'root');
        (root.data as { update: Record<string, unknown> }).update['_meta'] = {
          'qwen.session.recordId': 'root-record',
        };
        const nested = makeTextChunkWithParent(2, 'nested', 'agent-1');
        (
          nested.data as { update: { _meta: Record<string, unknown> } }
        ).update._meta['qwen.session.recordId'] = 'nested-record';

        if (method === 'seed') {
          engine.seed({ compactedTurns: [root, nested], lastEventId: 2 });
        } else {
          engine.seedReplayEvents([root, nested]);
        }
        engine.ingest(makeUserMessage(3, 'a'));
        engine.ingest(makeUserMessage(4, 'b'));
        engine.ingest(makeUserMessage(5, 'c'));

        expect(markerOf(engine.snapshot())?.data).toMatchObject({
          recordId: 'nested-record',
        });
        expect(markerOf(engine.snapshot('summary'))?.data).toMatchObject({
          recordId: 'root-record',
        });
      },
    );

    it('seeded engine stamps marker with recordId observed on post-seed ingest', () => {
      // A seed resets activeRecordId; subsequent ingest must rebuild it.
      // seed は activeRecordId をリセットするので、その後の ingest で再構築しなければならない。
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
      });
      engine.seed({
        compactedTurns: [makeTextChunk(1, 'seeded')],
        lastEventId: 1,
      });
      const bounded: BridgeEvent = {
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'post-seed' },
            _meta: { 'qwen.session.recordId': 'record-post-seed' },
          },
        },
      };
      engine.ingest(bounded);
      engine.ingest(makeUserMessage(3, 'x'));
      engine.ingest(makeUserMessage(4, 'y'));

      const snap = engine.snapshot();
      const marker = markerOf(snap);
      expect(marker?.data).toMatchObject({
        recordId: 'record-post-seed',
      });
    });
  });

  // 【補足】ライブジャーナルの適応的成長（adaptive growth）の検証。
  // 上限超過時、削除の前に onJournalGrowth（JournalGrowthAdvisor）へ「上限を上げてよいか」を問い合わせる。
  // 本番では session-control-plane.ts が journalGrowthPolicy.ts のポリシー（デーモン全体の
  // 成長プール。daemon-memory-budget.ts の journalGrowthPoolMb() が原資）に接続する。
  // 主なルール:
  // 1. より大きな上限を返せば引き上げ、undefined / 例外なら通常の削除へ
  // 2. 拒否後は JOURNAL_GROWTH_REASK_INTERVAL_MS（10 秒）経つまで再問い合わせしない（throttle）
  // 3. 保持できる件数が増えない承認は受け入れず元に戻す（プールを無駄に消費しない）
  // 4. 1 回の超過で最大 64 回まで中間の承認をたどる（JOURNAL_GROWTH_MAX_GRANTS_PER_BREACH）
  // journalLimits() は現在有効な上限を返すテスト向けのアクセサ。
  describe('adaptive live-journal growth', () => {
    const markerOf = (snap: { liveJournal: BridgeEvent[] }) =>
      snap.liveJournal.find((e) => e.type === 'history_truncated');
    // Pinned entry baseline: advisor fixtures and grown-cap assertions in
    // this block encode it, so constructors pin it instead of mirroring
    // the unpinned DEFAULT_MAX_JOURNAL_EVENTS.
    //
    // 日本語
    // 件数上限の基準値を固定したもの: このブロックのアドバイザー用フィクスチャや、成長後の上限の
    // アサーションはこの値を前提にしているので、各コンストラクタは（変わり得る）
    // DEFAULT_MAX_JOURNAL_EVENTS に追従させず、この値を明示的に渡す。
    const ENTRY_BASELINE = 10_000;

    // 【補足】検証内容: 毎回 2 倍を承認するアドバイザーなら、件数上限 2 を超えても削除されず、
    // 5 件すべてが残り、上限が 2 → 4 → 8 件（バイトも 8 → 16 → 32 MiB）と引き上げられること。
    it('grows the caps instead of evicting when the advisor grants headroom', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        onJournalGrowth: (current) => ({
          maxEvents: current.maxEvents * 2,
          maxBytes: current.maxBytes * 2,
        }),
      });
      for (let i = 1; i <= 5; i++) {
        engine.ingest(makeUserMessage(i, `message-${i}`));
      }

      const snap = engine.snapshot();
      expect(markerOf(snap)).toBeUndefined();
      expect(snap.liveJournal.map((e) => e.id)).toEqual([1, 2, 3, 4, 5]);
      // Two breaches (entries 3 and 5), each doubling the caps.
      // 超過は 2 回（3 件目と 5 件目）で、それぞれ上限を 2 倍にしている。
      expect(engine.journalLimits()).toEqual({
        maxEvents: 8,
        maxBytes: 32 * 1024 * 1024,
      });
    });

    // 【補足】検証内容: アドバイザーには常に「その時点で有効な（成長済みの）上限」が渡されること。
    // 3 回目で拒否（undefined）する。seen.push({ ...current }) はスプレッドでコピーを記録している。
    it('passes the current (already grown) caps to the advisor', () => {
      const seen: Array<{ maxEvents: number; maxBytes: number }> = [];
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 1,
        maxJournalBytes: 8 * 1024 * 1024,
        onJournalGrowth: (current) => {
          seen.push({ ...current });
          return seen.length < 3
            ? {
                maxEvents: current.maxEvents * 2,
                maxBytes: current.maxBytes * 2,
              }
            : undefined;
        },
      });
      for (let i = 1; i <= 6; i++) {
        engine.ingest(makeUserMessage(i, `message-${i}`));
      }

      // Each ask reports the caps as grown by the previous grant; the third
      // ask (which refuses) still observes the grown caps.
      //
      // 日本語
      // 各問い合わせは、直前の承認で成長した上限を報告する。拒否する 3 回目の問い合わせも、
      // 成長済みの上限を受け取る。
      expect(seen).toEqual([
        { maxEvents: 1, maxBytes: 8 * 1024 * 1024 },
        { maxEvents: 2, maxBytes: 16 * 1024 * 1024 },
        { maxEvents: 4, maxBytes: 32 * 1024 * 1024 },
      ]);
    });

    // 【補足】検証内容: アドバイザーが拒否（undefined）したら、固定上限と同じく古いものから削除されること。
    it('falls back to eviction when the advisor refuses', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
        onJournalGrowth: () => undefined,
      });
      for (let i = 1; i <= 4; i++) {
        engine.ingest(makeUserMessage(i, `message-${i}`));
      }

      const snap = engine.snapshot();
      expect(markerOf(snap)?.data).toMatchObject({
        truncatedEvents: 2,
        retainedEvents: 2,
        maxEvents: 2,
      });
      expect(
        snap.liveJournal.filter((e) => e.id !== undefined).map((e) => e.id),
      ).toEqual([3, 4]);
    });

    // 【補足】検証内容: アドバイザーが例外を投げても ingest() は失敗せず削除にフォールバックし、
    // 例外は拒否として扱われて間引き（throttle）の対象になること。
    it('degrades to eviction when the advisor throws', () => {
      const advisor = vi.fn(() => {
        throw new Error('advisor exploded');
      });
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
        onJournalGrowth: advisor,
      });
      for (let i = 1; i <= 4; i++) {
        engine.ingest(makeUserMessage(i, `message-${i}`));
      }

      const snap = engine.snapshot();
      expect(markerOf(snap)).toBeDefined();
      expect(snap.liveJournal.filter((e) => e.id !== undefined)).toHaveLength(
        2,
      );
      // A thrown advisor is recorded as a refusal: the second breach must
      // be swallowed by the throttle, not re-ask on the hot ingest path.
      //
      // 日本語
      // 例外を投げたアドバイザーは拒否として記録される: 2 回目の超過は間引きに吸収されなければ
      // ならず、頻繁に呼ばれる ingest の経路（hot path）で再度問い合わせてはいけない。
      expect(advisor).toHaveBeenCalledTimes(1);
    });

    it('treats a non-growing or malformed grant as a refusal', () => {
      // The clock advances between breaches so the refusal throttle does
      // not swallow the second ask — both fixtures must actually be
      // consumed. Infinity (not NaN) is the malformed value: it passes the
      // `>` size comparisons, so only the safe-integer guard can refuse it.
      //
      // 日本語
      // 間引きが 2 回目の問い合わせを吸収しないよう、超過の合間に時計を進める — 用意した
      // フィクスチャが実際にすべて消費されなければならない。不正値として（NaN ではなく）Infinity を
      // 使う: Infinity は `>` による大小比較を通過してしまうので、安全な整数かどうかの検査
      // （Number.isSafeInteger 相当）だけがそれを拒否できる。
      // 【補足】now オプションでテスト用の時計を差し込み、clockMs を進めて throttle 期間を経過させている。
      let clockMs = 1_000_000;
      const grants: Array<{ maxEvents: number; maxBytes: number } | undefined> =
        [
          // bytes not larger than current
          // バイト数が現在値より大きくない
          { maxEvents: 10, maxBytes: 8 * 1024 * 1024 },
          // not a safe integer
          // 安全な整数ではない
          { maxEvents: 10, maxBytes: Number.POSITIVE_INFINITY },
          // maxEvents not a safe integer; the bytes side here is valid and
          // growing, so only the maxEvents safe-integer conjunct refuses it.
          // maxEvents が安全な整数ではない。ここではバイト側は有効かつ増加しているので、
          // maxEvents の安全な整数チェックの条件だけがこれを拒否する。
          { maxEvents: Number.POSITIVE_INFINITY, maxBytes: 16 * 1024 * 1024 },
        ];
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        now: () => clockMs,
        onJournalGrowth: () => grants.shift(),
      });
      engine.ingest(makeUserMessage(1, 'message-1'));
      engine.ingest(makeUserMessage(2, 'message-2'));
      engine.ingest(makeUserMessage(3, 'message-3'));
      clockMs += 10_000;
      engine.ingest(makeUserMessage(4, 'message-4'));
      clockMs += 10_000;
      engine.ingest(makeUserMessage(5, 'message-5'));

      const snap = engine.snapshot();
      expect(markerOf(snap)).toBeDefined();
      expect(engine.journalLimits()).toEqual({
        maxEvents: 2,
        maxBytes: 8 * 1024 * 1024,
      });
      expect(grants).toHaveLength(0);
    });

    it('refuses a grant that grows bytes but shrinks the entry cap', () => {
      // A misbehaving advisor must never lower a cap mid-turn; only the
      // `maxEvents >= current` acceptance clause guards that.
      //
      // 日本語
      // 行儀の悪いアドバイザーであっても、ターンの途中で上限を下げさせてはならない。それを防ぐのは
      // 受け入れ条件の `maxEvents >= current` の節だけである。
      const advisor = vi.fn(() => ({
        maxEvents: 1,
        maxBytes: 16 * 1024 * 1024,
      }));
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        onJournalGrowth: advisor,
      });
      for (let i = 1; i <= 3; i++) {
        engine.ingest(makeUserMessage(i, `message-${i}`));
      }

      expect(advisor).toHaveBeenCalledTimes(1);
      expect(engine.journalLimits()).toEqual({
        maxEvents: 2,
        maxBytes: 8 * 1024 * 1024,
      });
      const snap = engine.snapshot();
      expect(markerOf(snap)).toBeDefined();
      expect(snap.liveJournal.filter((e) => e.id !== undefined)).toHaveLength(
        2,
      );
    });

    it('grows the caps on a byte-cap breach while under the entry cap', () => {
      // The canonical trigger: a few very large events cross the byte cap
      // while the entry count stays low. Explicit byte lengths keep the
      // breach independent of envelope serialization size.
      //
      // 日本語
      // 典型的なきっかけ: 件数は少ないまま、少数の非常に大きなイベントがバイト上限を超える場合。
      // バイト長を明示的に渡すことで、超過がイベント外枠のシリアライズ後サイズに左右されないようにしている。
      // 【補足】ingest() の第 2 引数 byteLength は、呼び出し側（EventBus）が計算済みのサイズを渡すためのもの。
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: ENTRY_BASELINE,
        maxJournalBytes: 300,
        onJournalGrowth: (current) => ({
          maxEvents: current.maxEvents * 2,
          maxBytes: current.maxBytes * 2,
        }),
      });
      engine.ingest(makeUserMessage(1, 'first large event'), 200);
      engine.ingest(makeUserMessage(2, 'second large event'), 200);

      const snap = engine.snapshot();
      expect(markerOf(snap)).toBeUndefined();
      expect(snap.liveJournal.filter((e) => e.id !== undefined)).toHaveLength(
        2,
      );
      expect(engine.journalLimits()).toEqual({
        maxEvents: ENTRY_BASELINE * 2,
        maxBytes: 600,
      });
    });

    it('evicts down to the raised cap when a partial grant does not resolve the breach', () => {
      // A partial grant leaves the journal over the raised cap; the
      // eviction loop must still trim the excess and stamp the marker.
      //
      // 日本語
      // 部分的な承認では、ジャーナルは引き上げ後の上限をまだ超えたままになる。削除ループは
      // それでも超過分を削り、マーカーを付けなければならない。
      // 【補足】150+150+300=600 > 450 なので、最古の 1 件を捨てて 450 に収める。
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: ENTRY_BASELINE,
        maxJournalBytes: 300,
        onJournalGrowth: () => ({ maxEvents: ENTRY_BASELINE, maxBytes: 450 }),
      });
      engine.ingest(makeUserMessage(1, 'first large event'), 150);
      engine.ingest(makeUserMessage(2, 'second large event'), 150);
      engine.ingest(makeUserMessage(3, 'third large event'), 300);

      expect(engine.journalLimits()).toEqual({
        maxEvents: ENTRY_BASELINE,
        maxBytes: 450,
      });
      const snap = engine.snapshot();
      expect(markerOf(snap)?.data).toMatchObject({
        scope: 'live_journal',
        truncatedEvents: 1,
        maxBytes: 450,
      });
      expect(
        snap.liveJournal.filter((e) => e.id !== undefined).map((e) => e.id),
      ).toEqual([2, 3]);
    });

    it('refuses a grant that cannot retain more than eviction already keeps', () => {
      // The newest entry alone exceeds the granted cap, so eviction retains
      // exactly one entry with or without the grant. The walk applies the
      // flat 400-byte grant tentatively, sees no retention gain, asks again
      // from 400, receives no further growth, and rolls back — the caps
      // must stay at the baseline and eviction still keeps the oversized
      // survivor, with the pool never charged.
      //
      // 日本語
      // 最新のエントリ単体で承認後の上限を超えるので、承認があってもなくても削除で残るのは
      // ちょうど 1 件になる。探索（walk）は一律 400 バイトの承認を仮に適用し、保持数が増えないのを
      // 確認して、400 から再度問い合わせ、それ以上の成長が得られないので元に戻す（ロールバック）。
      // 上限は基準値のままで、削除は大きすぎる生き残りの 1 件を保持し、プールは一切消費されない。
      const advisor = vi.fn(() => ({
        maxEvents: ENTRY_BASELINE,
        maxBytes: 400,
      }));
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: ENTRY_BASELINE,
        maxJournalBytes: 300,
        onJournalGrowth: advisor,
      });
      engine.ingest(makeUserMessage(1, 'first large event'), 150);
      engine.ingest(makeUserMessage(2, 'second large event'), 150);
      engine.ingest(makeUserMessage(3, 'third large event'), 300);

      expect(advisor).toHaveBeenCalledTimes(2);
      expect(engine.journalLimits()).toEqual({
        maxEvents: ENTRY_BASELINE,
        maxBytes: 300,
      });
      const snap = engine.snapshot();
      expect(markerOf(snap)?.data).toMatchObject({
        scope: 'live_journal',
        truncatedEvents: 2,
        maxBytes: 300,
      });
      expect(
        snap.liveJournal.filter((e) => e.id !== undefined).map((e) => e.id),
      ).toEqual([3]);
    });

    it('walks through intermediate grants to reach a later grant that retains more', () => {
      // An 8 MiB baseline facing a ~6 MiB event followed by a ~20 MiB
      // event needs 32 MiB to retain both. The first doubling to 16 MiB
      // still retains only the newest event; refusing it there evicts the
      // older event forever even though headroom exists. The walk must
      // keep going through reachable intermediate grants until retention
      // improves.
      //
      // 日本語
      // 8 MiB の基準値で、約 6 MiB のイベントの後に約 20 MiB のイベントが来ると、両方を保持するには
      // 32 MiB が必要になる。最初の倍増（16 MiB）ではまだ最新のイベントしか保持できないが、そこで
      // 拒否してしまうと、余裕があるにもかかわらず古いイベントは永久に捨てられる。探索は、保持数が
      // 改善するまで到達可能な中間の承認をたどり続けなければならない。
      const MiB = 1024 * 1024;
      const advisor = vi.fn(
        (current: { maxEvents: number; maxBytes: number }) =>
          current.maxBytes >= 32 * MiB
            ? undefined
            : {
                maxEvents: current.maxEvents * 2,
                maxBytes: current.maxBytes * 2,
              },
      );
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: ENTRY_BASELINE,
        maxJournalBytes: 8 * MiB,
        onJournalGrowth: advisor,
      });
      engine.ingest(makeUserMessage(1, 'older event'), 6 * MiB);
      engine.ingest(makeUserMessage(2, 'newer event'), 20 * MiB);

      expect(advisor).toHaveBeenCalledTimes(2);
      expect(engine.journalLimits()).toEqual({
        maxEvents: ENTRY_BASELINE * 4,
        maxBytes: 32 * MiB,
      });
      const snap = engine.snapshot();
      expect(markerOf(snap)).toBeUndefined();
      expect(
        snap.liveJournal.filter((e) => e.id !== undefined).map((e) => e.id),
      ).toEqual([1, 2]);
    });

    it('never charges growth when no reachable cap can retain more', () => {
      // Each oversized event survives alone at every cap the advisor can
      // reach: retaining two of them needs 3000 bytes, but the advisor
      // stops granting at 1200. The walk must run to that refusal and roll
      // back — repeated breaches may not ratchet the caps upward while
      // preserving nothing extra.
      //
      // 日本語
      // 大きすぎる各イベントは、アドバイザーが到達できるどの上限でも単独でしか生き残れない:
      // 2 つ保持するには 3000 バイト必要だが、アドバイザーは 1200 で承認をやめる。探索はその拒否まで
      // 進んでからロールバックしなければならない — 超過を繰り返すたびに、何も余分に保持しないまま
      // 上限がじわじわ（ラチェットのように）上がっていってはならない。
      let clockMs = 0;
      const advisor = vi.fn((current: { maxBytes: number }) =>
        current.maxBytes >= 1200
          ? undefined
          : { maxEvents: ENTRY_BASELINE, maxBytes: current.maxBytes * 2 },
      );
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: ENTRY_BASELINE,
        maxJournalBytes: 300,
        now: () => clockMs,
        onJournalGrowth: advisor,
      });
      for (let i = 1; i <= 3; i++) {
        clockMs += 10_000; // clear the refusal throttle between breaches （超過の合間に拒否の間引きを解除する）
        engine.ingest(makeUserMessage(i, `oversized-${i}`), 1500);
      }

      // The first breach is a length-1 journal (no ask: the survivor is
      // kept regardless); each of the next two breaches walks two
      // intermediate grants and then hits the refusal.
      //
      // 日本語
      // 最初の超過は長さ 1 のジャーナルなので問い合わせない（生き残りはどのみち保持される）。
      // 続く 2 回の超過では、それぞれ中間の承認を 2 つたどり（300→600→1200）、その後拒否に当たる。
      // 【補足】よって呼び出し回数は 2 回 ×（承認 2 + 拒否 1）= 6 回。
      expect(advisor).toHaveBeenCalledTimes(6);
      expect(engine.journalLimits()).toEqual({
        maxEvents: ENTRY_BASELINE,
        maxBytes: 300,
      });
      const snap = engine.snapshot();
      expect(
        snap.liveJournal.filter((e) => e.id !== undefined).map((e) => e.id),
      ).toEqual([3]);
    });

    it('rolls back and records a refusal when the walk exhausts its step budget', () => {
      // A misbehaving advisor granting strictly-growing-but-non-retaining
      // caps drives the walk to its step budget; the engine must roll the
      // caps back, charge nothing, and throttle re-asks like any other
      // refusal.
      //
      // 日本語
      // 厳密に増加はするが保持数を増やさない上限を承認し続ける行儀の悪いアドバイザーは、探索を
      // ステップ予算の上限まで進ませる。エンジンは上限をロールバックし、何も消費せず、他の拒否と
      // 同様に再問い合わせを間引かなければならない。
      const advisor = vi.fn(
        (current: { maxEvents: number; maxBytes: number }) => ({
          maxEvents: current.maxEvents + 100,
          maxBytes: current.maxBytes + 1,
        }),
      );
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
        maxJournalBytes: 300,
        now: () => 0,
        onJournalGrowth: advisor,
      });
      engine.ingest(makeUserMessage(1, 'first large event'), 250);
      engine.ingest(makeUserMessage(2, 'second large event'), 250);

      // 64 non-improving grants exhaust the per-breach walk budget; the
      // caps roll back to the baseline.
      // 改善しない承認が 64 回続くと 1 回の超過あたりの探索予算を使い切り、上限は基準値に戻る。
      expect(advisor).toHaveBeenCalledTimes(64);
      expect(engine.journalLimits()).toEqual({
        maxEvents: 2,
        maxBytes: 300,
      });

      // Exhaustion counts as a refusal: a breach inside the throttle
      // window must not re-ask on the hot ingest path.
      // 予算切れも拒否として数える: 間引き期間内の超過で、頻繁に通る ingest 経路から再度問い合わせてはならない。
      engine.ingest(makeUserMessage(3, 'third large event'), 250);
      expect(advisor).toHaveBeenCalledTimes(64);
      const snap = engine.snapshot();
      expect(markerOf(snap)).toBeDefined();
      expect(
        snap.liveJournal.filter((e) => e.id !== undefined).map((e) => e.id),
      ).toEqual([3]);
    });

    it('does not ask for growth when the breaching append is a turn boundary', () => {
      // compactCurrentTurn() discards the journal immediately after the
      // boundary append, so a grant would charge the shared pool while
      // buying zero eviction.
      //
      // 日本語
      // compactCurrentTurn() は境界イベントを追記した直後にジャーナルを破棄するので、ここで承認すると
      // 削除を 1 件も防げないまま共有プールを消費することになる。
      const advisor = vi.fn(() => ({
        maxEvents: 10_000,
        maxBytes: 16 * 1024 * 1024,
      }));
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        onJournalGrowth: advisor,
      });
      engine.ingest(makeUserMessage(1, 'message-1'));
      engine.ingest(makeUserMessage(2, 'message-2'));
      engine.ingest(makeTurnComplete(3));

      expect(advisor).not.toHaveBeenCalled();
      expect(engine.journalLimits()).toEqual({
        maxEvents: 2,
        maxBytes: 8 * 1024 * 1024,
      });
    });

    it('stamps the truncation marker with the grown caps after growth then eviction', () => {
      // The marker contract: maxBytes / maxEvents reflect the caps in
      // force, which may already have grown when the pool later refuses.
      //
      // 日本語
      // マーカーの約束事: maxBytes / maxEvents は現在有効な上限を表す。プールが後で拒否した時点では、
      // 上限はすでに成長済みであり得る。
      // 【補足】1 回目だけ 2 倍を承認（2→4 件）、以降は拒否するので、6 件目でマーカーには 4 が記録される。
      let granted = false;
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        onJournalGrowth: (current) => {
          if (granted) return undefined;
          granted = true;
          return {
            maxEvents: current.maxEvents * 2,
            maxBytes: current.maxBytes * 2,
          };
        },
      });
      for (let i = 1; i <= 6; i++) {
        engine.ingest(makeUserMessage(i, `message-${i}`));
      }

      expect(engine.journalLimits()).toEqual({
        maxEvents: 4,
        maxBytes: 16 * 1024 * 1024,
      });
      const snap = engine.snapshot();
      expect(markerOf(snap)?.data).toMatchObject({
        scope: 'live_journal',
        maxEvents: 4,
        maxBytes: 16 * 1024 * 1024,
      });
    });

    // 【補足】検証内容: 拒否された後、10 秒（JOURNAL_GROWTH_REASK_INTERVAL_MS）経つまでは超過しても
    // アドバイザーを呼ばず、経過後に再び呼ぶこと。
    it('throttles re-asks after a refusal until the interval elapses', () => {
      let clockMs = 0;
      const advisor = vi.fn(() => undefined);
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 1,
        now: () => clockMs,
        onJournalGrowth: advisor,
      });
      engine.ingest(makeUserMessage(1, 'a'));
      engine.ingest(makeUserMessage(2, 'b'));
      expect(advisor).toHaveBeenCalledTimes(1);

      // Still over the cap, but inside the refusal throttle window.
      // まだ上限を超えているが、拒否による間引き期間の内側にいる。
      engine.ingest(makeUserMessage(3, 'c'));
      engine.ingest(makeUserMessage(4, 'd'));
      expect(advisor).toHaveBeenCalledTimes(1);

      clockMs += 10_000;
      engine.ingest(makeUserMessage(5, 'e'));
      expect(advisor).toHaveBeenCalledTimes(2);
    });

    it('re-asks after a refusal when the clock source jumps backward', () => {
      // A wall-clock source can move backward (NTP correction, manual set);
      // the throttle window must expire rather than suppress asks until the
      // old reading is reached again.
      //
      // 日本語
      // 壁時計の時刻源は過去に戻ることがある（NTP による補正、手動設定）。その場合、間引き期間は
      // 古い時刻に再び到達するまで問い合わせを抑え続けるのではなく、期限切れにならなければならない。
      // 【補足】既定の performance.now() は単調増加だが、now オプションで差し込まれた時計にも耐えるための検証。
      let clockMs = 100_000;
      const advisor = vi.fn(() => undefined);
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 1,
        now: () => clockMs,
        onJournalGrowth: advisor,
      });
      engine.ingest(makeUserMessage(1, 'a'));
      engine.ingest(makeUserMessage(2, 'b'));
      expect(advisor).toHaveBeenCalledTimes(1);

      clockMs = 50_000;
      engine.ingest(makeUserMessage(3, 'c'));
      expect(advisor).toHaveBeenCalledTimes(2);
    });

    // 【補足】検証内容: 時計が進まなくても、ターン境界で拒否の間引きがリセットされ、次のターンの
    // 超過では再び問い合わせること。
    it('resets the refusal throttle at a turn boundary', () => {
      const clockMs = 0;
      const advisor = vi.fn(() => undefined);
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 1,
        now: () => clockMs,
        onJournalGrowth: advisor,
      });
      engine.ingest(makeUserMessage(1, 'a'));
      engine.ingest(makeUserMessage(2, 'b'));
      expect(advisor).toHaveBeenCalledTimes(1);

      engine.ingest(makeTurnComplete(3));
      engine.ingest(makeUserMessage(4, 'c'));
      engine.ingest(makeUserMessage(5, 'd'));
      expect(advisor).toHaveBeenCalledTimes(2);
    });

    it('clears the refusal throttle when a re-ask is granted', () => {
      // A refusal at t0, a backward clock jump that lets a re-ask grant,
      // then a breach back inside [t0, t0+10s): the grant must have
      // cleared the stale refusal, or the engine throttles asks the pool
      // is willing to grant.
      //
      // 日本語
      // t0 で拒否、時計が過去へ飛んだことで再問い合わせが承認され、その後 [t0, t0+10 秒) の範囲内で
      // 再び超過する、という流れ。承認によって古い拒否記録が消えていなければならない。そうでないと、
      // プールが承認するつもりの問い合わせまでエンジンが間引いてしまう。
      let clockMs = 100_000;
      let calls = 0;
      const advisor = vi.fn(() => {
        calls += 1;
        return calls === 2
          ? { maxEvents: 2, maxBytes: 16 * 1024 * 1024 }
          : undefined;
      });
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 1,
        maxJournalBytes: 8 * 1024 * 1024,
        now: () => clockMs,
        onJournalGrowth: advisor,
      });
      engine.ingest(makeUserMessage(1, 'a'));
      engine.ingest(makeUserMessage(2, 'b'));
      expect(advisor).toHaveBeenCalledTimes(1);

      clockMs = 50_000;
      engine.ingest(makeUserMessage(3, 'c'));
      expect(advisor).toHaveBeenCalledTimes(2);
      expect(engine.journalLimits().maxEvents).toBe(2);

      clockMs = 105_000;
      engine.ingest(makeUserMessage(4, 'd'));
      expect(advisor).toHaveBeenCalledTimes(3);
    });

    // 【補足】検証内容: 成長した上限はターン境界をまたいでも維持されること（ターンごとに基準値へ戻さない）。
    it('keeps grown caps across turn boundaries', () => {
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 2,
        maxJournalBytes: 8 * 1024 * 1024,
        onJournalGrowth: (current) => ({
          maxEvents: current.maxEvents * 4,
          maxBytes: current.maxBytes * 4,
        }),
      });
      for (let i = 1; i <= 5; i++) {
        engine.ingest(makeUserMessage(i, `message-${i}`));
      }
      engine.ingest(makeTurnComplete(6));
      expect(engine.journalLimits()).toEqual({
        maxEvents: 8,
        maxBytes: 32 * 1024 * 1024,
      });
    });

    it('accepts growth from the summary journal once it breaches alone', () => {
      // Nested frames pressure only the full journal, so an early refusal
      // evicts a root frame from the full journal while the summary journal
      // retains it. The journals then diverge, and a later root append that
      // breaches the summary journal must compute its growth decision from
      // the summary journal's own tail — not the full journal's.
      //
      // 日本語
      // ネストしたフレームは full ジャーナルにだけ負荷をかけるので、早い段階での拒否により full
      // ジャーナルからはルートのフレームが削除されるが、summary ジャーナルはそれを保持している。
      // こうして両ジャーナルの内容が食い違った後、summary ジャーナルを超過させるルートの追記は、
      // full ジャーナルではなく summary ジャーナル自身の末尾から成長の判断を計算しなければならない。
      let clockMs = 1_000_000;
      const asks: Array<{ maxEvents: number; maxBytes: number }> = [];
      const grants: Array<{ maxEvents: number; maxBytes: number } | undefined> =
        [
          undefined, // first breach (full journal): refuse （1 回目の超過（full ジャーナル）: 拒否）
          { maxEvents: 100, maxBytes: 120 }, // second breach (full): accept （2 回目の超過（full）: 承認）
          { maxEvents: 100, maxBytes: 140 }, // third breach (summary): accept （3 回目の超過（summary）: 承認）
        ];
      const engine = new TurnBoundaryCompactionEngine({
        maxJournalEvents: 100,
        maxJournalBytes: 100,
        now: () => clockMs,
        onJournalGrowth: (current) => {
          asks.push({ ...current });
          return grants.shift();
        },
      });
      engine.ingest(makeUserMessage(1, 'root-1'), 70);
      engine.ingest(makeTextChunkWithParent(2, 'nested', 'agent-1'), 60);
      // Past the refusal throttle: the new breach gets a fresh ask.
      // 拒否の間引き期間を過ぎたので、新しい超過では改めて問い合わせが行われる。
      clockMs += 10_000;
      engine.ingest(makeUserMessage(3, 'root-2'), 60);

      // The third ask reports the caps grown by the full journal's grant,
      // proving the summary breach was consulted separately after it.
      //
      // 日本語
      // 3 回目の問い合わせは full ジャーナルの承認で成長した上限を報告している。これは、その後に
      // summary の超過について別途問い合わせが行われたことの証拠になる。
      expect(asks).toEqual([
        { maxEvents: 100, maxBytes: 100 },
        { maxEvents: 100, maxBytes: 100 },
        { maxEvents: 100, maxBytes: 120 },
      ]);
      expect(engine.journalLimits()).toEqual({
        maxEvents: 100,
        maxBytes: 140,
      });
      const summary = engine.snapshot('summary');
      expect(markerOf(summary)).toBeUndefined();
      expect(summary.liveJournal.map((event) => event.id)).toEqual([1, 3]);
    });
  });

  // 【補足】複数ターンのセッションで、各ターンが独立に畳み込まれる（ターンをまたいでマージしない）ことを検証する。
  describe('multi-turn sessions', () => {
    it('compacts multiple turns independently', () => {
      const engine = new TurnBoundaryCompactionEngine();
      // Turn 1
      // ターン 1
      engine.ingest(makeUserMessage(1, 'Hello'));
      engine.ingest(makeTextChunk(2, 'Hi'));
      engine.ingest(makeTextChunk(3, ' there'));
      engine.ingest(makeTurnComplete(4));
      // Turn 2
      // ターン 2
      engine.ingest(makeUserMessage(5, 'Bye'));
      engine.ingest(makeTextChunk(6, 'Good'));
      engine.ingest(makeTextChunk(7, 'bye'));
      engine.ingest(makeTurnComplete(8));

      const snap = engine.snapshot();
      expect(snap.lastEventId).toBe(8);
      // Turn 1: user + merged_text + turn_complete
      // Turn 2: user + merged_text + turn_complete
      // ターン 1: ユーザー + マージ済みテキスト + turn_complete
      // ターン 2: ユーザー + マージ済みテキスト + turn_complete
      expect(snap.compactedTurns).toHaveLength(6);
      const texts = extractTexts(snap.compactedTurns);
      expect(texts).toContain('Hello');
      expect(texts).toContain('Hi there');
      expect(texts).toContain('Bye');
      expect(texts).toContain('Goodbye');
    });
  });

  // 【補足】turn_error（エラーやキャンセルで終わったターン）でも turn_complete と同じく畳み込むこと。
  // 途中までの応答も失わずにリプレイできるようにするため。
  describe('turn_error compaction', () => {
    it('compacts on turn_error the same as turn_complete', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'partial'));
      engine.ingest(makeTextChunk(2, ' response'));
      engine.ingest(makeTurnError(3));

      const snap = engine.snapshot();
      expect(snap.compactedTurns).toHaveLength(2); // merged text + turn_error （マージ済みテキスト + turn_error）
      expect(snap.liveJournal).toHaveLength(0);
      const texts = extractTexts(snap.compactedTurns);
      expect(texts).toEqual(['partial response']);
    });
  });

  // 【補足】snapshot() の一貫性: 呼ぶたびに新しい配列（防御的コピー）を返し、呼び出し側が配列を
  // 変更してもエンジン内部の状態が壊れないこと。lastEventId は常に取り込み済みの最新 id と一致すること。
  // toBe は参照の同一性（Java の ==）、toEqual は内容の等価性（equals 相当）を比べる。
  describe('snapshot consistency', () => {
    it('returns defensive copies', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'test'));
      engine.ingest(makeTurnComplete(2));

      const a = engine.snapshot();
      const b = engine.snapshot();
      expect(a.compactedTurns).not.toBe(b.compactedTurns);
      expect(a.compactedTurns).toEqual(b.compactedTurns);
      expect(a.liveJournal).not.toBe(b.liveJournal);
    });

    it('lastEventId is always consistent with content', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'a'));
      expect(engine.snapshot().lastEventId).toBe(1);

      engine.ingest(makeTextChunk(2, 'b'));
      expect(engine.snapshot().lastEventId).toBe(2);

      engine.ingest(makeTurnComplete(3));
      expect(engine.snapshot().lastEventId).toBe(3);
    });
  });

  // 【補足】seed(): 永続化済みのスナップショット（compactedTurns と lastEventId）からエンジンを
  // 初期化する。デーモン再起動後などにリプレイ状態を復元する用途。
  describe('seed', () => {
    it('seeds the engine from a persisted snapshot', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.seed({
        compactedTurns: [makeTextChunk(10, 'from disk'), makeTurnComplete(11)],
        lastEventId: 11,
      });

      // New events build on top of the seeded state
      // 新しいイベントは seed された状態の上に積み上がる
      engine.ingest(makeTextChunk(12, 'live'));
      engine.ingest(makeTurnComplete(13));

      const snap = engine.snapshot();
      expect(snap.compactedTurns).toHaveLength(4); // 2 seeded + 2 new （seed された 2 件 + 新しい 2 件）
      expect(snap.lastEventId).toBe(13);
    });

    it('seed clears in-flight slots so stale data does not corrupt post-seed output', () => {
      const engine = new TurnBoundaryCompactionEngine();
      // Populate in-flight state (no turn_complete to compact them)
      // 実行中の状態を作っておく（畳み込みを起こす turn_complete は送らない）
      engine.ingest(makeTextChunkWithParent(1, 'stale-sub', 'old-task'));
      engine.ingest(makeTextChunk(2, 'stale-top'));
      engine.ingest(makeToolCall(3, 'tc-stale', 'running'));

      // Seed replaces history — should also clear in-flight slots
      // seed は履歴を置き換える — 実行中のスロットもクリアされるべき
      engine.seed({
        compactedTurns: [makeTextChunk(100, 'seeded'), makeTurnComplete(101)],
        lastEventId: 101,
      });

      // Ingest fresh events and complete the turn
      // 新しいイベントを取り込み、ターンを完了させる
      engine.ingest(makeTextChunk(102, 'fresh'));
      engine.ingest(makeTurnComplete(103));

      const snap = engine.snapshot();
      const texts = extractTexts(snap.compactedTurns);
      // Should contain only seeded + fresh, not the stale pre-seed events
      // seed 分と新規分だけを含み、seed 前の古いイベントは含まないはず
      expect(texts).toEqual(['seeded', 'fresh']);
      expect(snap.compactedTurns).toHaveLength(4); // seeded text + seeded tc + fresh text + fresh tc （seed のテキスト + seed の turn_complete + 新規テキスト + 新規 turn_complete）
    });

    // 【補足】検証内容: seed で渡された compactedTurns にもバイト上限が適用され、古い方が捨てられて
    // マーカーが付くこと。
    it('applies the replay byte cap to seeded compacted turns', () => {
      const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 512 });

      engine.seed({
        compactedTurns: [
          makeTextChunk(10, `old-${'x'.repeat(600)}`),
          makeTextChunk(11, `new-${'y'.repeat(600)}`),
        ],
        lastEventId: 11,
      });

      const snap = engine.snapshot();
      expect(snap.lastEventId).toBe(11);
      expect(snap.liveJournal).toHaveLength(0);
      expect(snap.compactedTurns[0]?.type).toBe('history_truncated');
      expect(extractTexts(snap.compactedTurns)).toEqual([
        `new-${'y'.repeat(600)}`,
      ]);
      expect(snap.compactedTurns[0]?.data).toMatchObject({
        reason: 'replay_window_exceeded',
        truncatedEvents: 1,
        retainedEvents: 1,
        maxBytes: 512,
        fullTranscriptAvailable: true,
      });
    });

    // 【補足】検証内容: seed 後にライブのターンが追加されて上限を超えた場合、seed 由来のセグメントが
    // 捨てられること。seed 由来はターン単位ではないので truncatedTurns は付かない。
    it('evicts seeded replay segments when later live turns exceed the byte cap', () => {
      const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 512 });

      engine.seed({
        compactedTurns: [makeTextChunk(10, `seed-${'x'.repeat(600)}`)],
        lastEventId: 10,
      });
      engine.ingest(makeTextChunk(11, `live-${'y'.repeat(600)}`));
      engine.ingest(makeTurnComplete(12));

      const snap = engine.snapshot();
      expect(snap.lastEventId).toBe(12);
      expect(snap.liveJournal).toHaveLength(0);
      expect(snap.compactedTurns[0]?.type).toBe('history_truncated');
      expect(extractTexts(snap.compactedTurns)).toEqual([
        `live-${'y'.repeat(600)}`,
      ]);
      expect(snap.compactedTurns.at(-1)?.id).toBe(12);
      expect(snap.compactedTurns[0]?.data).toMatchObject({
        reason: 'replay_window_exceeded',
        truncatedEvents: 1,
        retainedEvents: 2,
        maxBytes: 512,
        fullTranscriptAvailable: true,
      });
      expect(
        (snap.compactedTurns[0]?.data as Record<string, unknown>)[
          'truncatedTurns'
        ],
      ).toBeUndefined();
    });
  });

  // 【補足】close() 後の ingest() は無視されること（セッション終了後の遅延イベントで状態が変わらない）。
  // 【補足】close() は実行中のスロット/ジャーナルも破棄するので、'before' も snapshot に残らない。
  describe('close', () => {
    it('ignores events after close', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTextChunk(1, 'before'));
      engine.close();
      engine.ingest(makeTextChunk(2, 'after'));

      const snap = engine.snapshot();
      expect(snap.compactedTurns).toHaveLength(0);
      expect(snap.liveJournal).toHaveLength(0);
    });
  });

  // 【補足】テキストをマージしたとき、update._meta は最後のチャンクのもの（usage 等の最新値）が残ること。
  describe('_meta preservation', () => {
    it('preserves _meta from the last text chunk', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Hello' },
            _meta: { usage: { input: 10 } },
          },
        },
      });
      engine.ingest({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: ' world' },
            _meta: { usage: { input: 10, output: 50 }, durationMs: 1200 },
          },
        },
      });
      engine.ingest(makeTurnComplete(3));

      const snap = engine.snapshot();
      const textEvent = snap.compactedTurns[0]!;
      const data = textEvent.data as { update: { _meta: unknown } };
      expect(data.update._meta).toEqual({
        usage: { input: 10, output: 50 },
        durationMs: 1200,
      });
    });
  });

  // 【補足】境界条件: 空のターン、id を持たない合成フレーム、思考・テキスト・ツールが入り混じるターン。
  describe('edge cases', () => {
    it('handles empty turn (turn_complete with no preceding events)', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeTurnComplete(1));

      const snap = engine.snapshot();
      expect(snap.compactedTurns).toHaveLength(1); // just turn_complete （turn_complete のみ）
      expect(snap.compactedTurns[0]!.type).toBe('turn_complete');
    });

    // 【補足】id の無いイベント（EventBus が採番しない合成フレーム）も畳み込みに含まれ、
    // lastEventId は id のあるイベントだけで更新されること。
    it('handles events without id (synthetic frames)', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest({
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'no id' },
          },
        },
      });
      engine.ingest(makeTurnComplete(1));

      const snap = engine.snapshot();
      expect(snap.lastEventId).toBe(1);
      const texts = extractTexts(snap.compactedTurns);
      expect(texts).toEqual(['no id']);
    });

    it('handles thought then text interleaved with tool calls', () => {
      const engine = new TurnBoundaryCompactionEngine();
      engine.ingest(makeThoughtChunk(1, 'thinking'));
      engine.ingest(makeThoughtChunk(2, '...'));
      engine.ingest(makeTextChunk(3, 'answer'));
      engine.ingest(makeToolCall(4, 'tc1', 'running'));
      engine.ingest(makeToolCallUpdate(5, 'tc1', 'done'));
      engine.ingest(makeTextChunk(6, 'after tool'));
      engine.ingest(makeTurnComplete(7));

      const snap = engine.snapshot();
      // thought + text("answer") + tool + text("after tool") + turn_complete
      // 思考 + テキスト("answer") + ツール + テキスト("after tool") + turn_complete
      expect(snap.compactedTurns).toHaveLength(5);

      const thoughtData = snap.compactedTurns[0]!.data as {
        update: { sessionUpdate: string; content: { text: string } };
      };
      expect(thoughtData.update.sessionUpdate).toBe('agent_thought_chunk');
      expect(thoughtData.update.content.text).toBe('thinking...');
    });
  });
});

// 【補足】トランスクリプトのレコード出所（provenance）に関する畳み込みの検証。
// _meta.qwenTranscript.sourceRecordIds は、そのイベントが永続化トランスクリプトのどのレコードから
// 来たかを示す。異なるレコードのテキストを 1 つにマージすると、クライアント側で「どのレコードの
// 表示か」が対応付けられなくなる（再生・分岐の起点がずれる）ため、境界を保つ必要がある。
describe('transcript record provenance compaction', () => {
  function updateOf(event: BridgeEvent): Record<string, unknown> {
    return (event.data as { update: Record<string, unknown> }).update;
  }

  function withSources(
    event: BridgeEvent,
    sourceRecordIds: string[],
  ): BridgeEvent {
    const update = (event.data as { update: Record<string, unknown> }).update;
    update['_meta'] = { qwenTranscript: { sourceRecordIds } };
    return event;
  }

  // 【補足】検証内容: 同じ record-a のチャンクはマージ、record-b は別イベントになること。
  it('merges text within one record but not across record boundaries', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(withSources(makeTextChunk(1, 'one '), ['record-a']));
    engine.ingest(withSources(makeTextChunk(2, 'two'), ['record-a']));
    engine.ingest(withSources(makeTextChunk(3, 'three'), ['record-b']));
    engine.ingest(makeTurnComplete(4));

    const textEvents = engine
      .snapshot()
      .compactedTurns.filter(
        (event) =>
          event.type === 'session_update' &&
          updateOf(event)['sessionUpdate'] === 'agent_message_chunk',
      );
    expect(
      textEvents.map(
        (event) => (updateOf(event)['content'] as { text: string }).text,
      ),
    ).toEqual(['one two', 'three']);
  });

  // 【補足】検証内容: sourceRecordIds を文字列連結（例: '::' 区切り）で比較すると
  // ['a::b','c'] と ['a','b::c'] が同じに見えてしまう。配列として構造的に比較するので、
  // 同じ親（task::x）でもこの 2 チャンクは別イベントのままになること。
  it('uses structured source identity for interleaved subagent chunks', () => {
    const engine = new TurnBoundaryCompactionEngine();
    const first = makeTextChunkWithParent(1, 'first', 'task::x');
    const second = makeTextChunkWithParent(2, 'second', 'task::x');
    engine.ingest(withSources(first, ['a::b', 'c']));
    engine.ingest(withSources(second, ['a', 'b::c']));
    engine.ingest(makeTurnComplete(3));

    const textEvents = engine
      .snapshot()
      .compactedTurns.filter(
        (event) =>
          event.type === 'session_update' &&
          updateOf(event)['sessionUpdate'] === 'agent_message_chunk',
      );
    expect(textEvents).toHaveLength(2);
  });

  // 【補足】検証内容: ツールを畳み込むとき、開始と結果のイベントの sourceRecordIds を出現順に
  // 重複なく和集合（union）にすること。toolCallId に '__proto__' を使っているのは、プレーンな
  // オブジェクトをマップ代わりにするとプロトタイプ汚染などで壊れる実装でないことを確かめるため【推測】。
  it('unions tool start and result source ids in event order', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(
      withSources(makeToolCall(1, '__proto__', 'running'), ['start-record']),
    );
    engine.ingest(
      withSources(makeToolCallUpdate(2, '__proto__', 'completed'), [
        'result-record',
        'start-record',
      ]),
    );
    engine.ingest(makeTurnComplete(3));

    const toolEvent = engine
      .snapshot()
      .compactedTurns.find(
        (event) =>
          event.type === 'session_update' &&
          updateOf(event)['toolCallId'] === '__proto__',
      );
    expect(updateOf(toolEvent!)['_meta']).toMatchObject({
      qwenTranscript: {
        sourceRecordIds: ['start-record', 'result-record'],
      },
    });
  });

  // 【補足】検証内容: 最初のチャンクにだけある qwenTranscript.branchRecordId（リプレイの分岐点、
  // チェックポイントのレコード ID）が、後続チャンクとマージした後も失われないこと。
  it('preserves a replay branch anchor while merging text chunks', () => {
    const engine = new TurnBoundaryCompactionEngine();
    const first = withSources(makeTextChunk(1, 'one '), ['assistant-record']);
    const firstUpdate = updateOf(first);
    firstUpdate['_meta'] = {
      qwenTranscript: {
        sourceRecordIds: ['assistant-record'],
        branchRecordId: 'checkpoint-record',
      },
    };
    engine.ingest(first);
    engine.ingest(withSources(makeTextChunk(2, 'two'), ['assistant-record']));
    engine.ingest(makeTurnComplete(3));

    const textEvents = engine
      .snapshot()
      .compactedTurns.filter(
        (event) =>
          event.type === 'session_update' &&
          updateOf(event)['sessionUpdate'] === 'agent_message_chunk',
      );
    expect(textEvents).toHaveLength(1);
    const textEvent = textEvents[0]!;
    expect((updateOf(textEvent)['content'] as { text: string }).text).toBe(
      'one two',
    );
    expect(updateOf(textEvent!)['_meta']).toMatchObject({
      qwenTranscript: {
        sourceRecordIds: ['assistant-record'],
        branchRecordId: 'checkpoint-record',
      },
    });
  });
});

// 【補足】EventBus（eventBus.ts）と圧縮エンジンを組み合わせた結合テスト。
// `new EventBus(100, undefined, engine)` の引数は、リングバッファのサイズ（直近イベントを保持する
// 件数）、購読者数の上限（undefined なら既定値）、圧縮エンジン。
// bus.seedReplayEvents() は永続化トランスクリプトから読んだイベントでリプレイ状態を初期化し、
// bus.snapshotReplay() はエンジンの snapshot() を返す。
describe('EventBus + CompactionEngine integration', () => {
  // 【補足】検証内容: seedReplayEvents() は id を採番して lastEventId を進め、compactedTurns に
  // 入れるが、リングバッファやライブジャーナルには入れないこと。そのため lastEventId: 0 から
  // 購読したクライアントには、リングから再送できない旨の state_resync_required
  // （reason: 'seeded_replay_not_in_ring'）が最初に届き、スナップショットでの再同期を促す。
  // [Symbol.asyncIterator]() で非同期イテレータ（for await で回せるもの）を直接取り出している。
  it('seedReplayEvents advances replay state without populating the ring or liveJournal', async () => {
    const engine = new TurnBoundaryCompactionEngine();
    const bus = new EventBus(100, undefined, engine);

    bus.seedReplayEvents([
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'loaded' },
          },
        },
        _meta: { serverTimestamp: 1_700_000_000_000 },
      },
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'history' },
          },
        },
      },
    ]);

    const snapshot = bus.snapshotReplay()!;
    expect(snapshot.lastEventId).toBe(2);
    expect(snapshot.compactedTurns).toHaveLength(2);
    expect(snapshot.liveJournal).toHaveLength(0);
    expect(snapshot.compactedTurns[0]!._meta?.['serverTimestamp']).toBe(
      1_700_000_000_000,
    );

    const iterator = bus.subscribe({ lastEventId: 0 })[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toMatchObject({
      type: 'state_resync_required',
      data: {
        reason: 'seeded_replay_not_in_ring',
        lastDeliveredId: 0,
        earliestAvailableId: 3,
      },
    });
    await iterator.return?.();
  });

  // 【補足】検証内容: seedReplayEvents() にもリプレイウィンドウのバイト上限が適用され、
  // 古いイベントが捨てられてマーカーが付くこと（ターン単位ではないので truncatedTurns は無い）。
  it('seedReplayEvents emits a bounded compacted replay window with a truncation marker', () => {
    const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 512 });
    const bus = new EventBus(100, undefined, engine);

    bus.seedReplayEvents([
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: `old-${'x'.repeat(600)}` },
          },
        },
      },
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `new-${'y'.repeat(600)}` },
          },
        },
      },
    ]);

    const snapshot = bus.snapshotReplay()!;
    expect(snapshot.lastEventId).toBe(2);
    expect(snapshot.liveJournal).toHaveLength(0);
    expect(snapshot.compactedTurns[0]?.type).toBe('history_truncated');
    expect(extractTexts(snapshot.compactedTurns)).toEqual([
      `new-${'y'.repeat(600)}`,
    ]);
    expect(snapshot.compactedTurns[0]?.data).toMatchObject({
      reason: 'replay_window_exceeded',
      truncatedEvents: 1,
      retainedEvents: 1,
      maxBytes: 512,
      fullTranscriptAvailable: true,
    });
    expect(
      (snapshot.compactedTurns[0]?.data as Record<string, unknown>)[
        'truncatedTurns'
      ],
    ).toBeUndefined();
  });

  // 【補足】検証内容: seed 時の削除は永続化レコード単位で行い、同じ recordId のイベントを
  // 途中で分断しないこと（old-record の 2 件をまとめて捨て、new-record の 2 件を残す）。
  it('seedReplayEvents evicts whole persisted records', () => {
    const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 512 });
    const bus = new EventBus(100, undefined, engine);
    const update = (recordId: string, text: string) => ({
      type: 'session_update' as const,
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `${text}-${'x'.repeat(600)}` },
          _meta: { 'qwen.session.recordId': recordId },
        },
      },
    });

    bus.seedReplayEvents([
      update('old-record', 'old-1'),
      update('old-record', 'old-2'),
      update('new-record', 'new-1'),
      update('new-record', 'new-2'),
    ]);

    const snapshot = bus.snapshotReplay()!;
    expect(snapshot.compactedTurns[0]?.type).toBe('history_truncated');
    expect(extractTexts(snapshot.compactedTurns)).toEqual([
      `new-1-${'x'.repeat(600)}`,
      `new-2-${'x'.repeat(600)}`,
    ]);
    expect(snapshot.compactedTurns[0]?.data).toMatchObject({
      truncatedEvents: 2,
      retainedEvents: 2,
      // Last-seen recordId before the retained window — `new-record`
      // lives inside the retained window, so it's also the last-seen
      // value across the whole seed. Stamped as a pagination anchor so
      // the client can issue `beforeRecordId: 'new-record'` even when
      // no session_update on the retained suffix carries one.
      //
      // 日本語
      // 保持ウィンドウより前で最後に見た recordId — `new-record` は保持ウィンドウの中にあるので、
      // seed 全体を通して最後に見た値でもある。ページングのアンカーとして付けておくことで、
      // 保持された末尾のどの session_update も recordId を持っていない場合でも、クライアントは
      // `beforeRecordId: 'new-record'` を指定して過去分を要求できる。
      // 【補足】後続テストのとおり、アンカーは「保持ウィンドウ内で最初の recordId」（削除境界）になる。
      recordId: 'new-record',
    });
  });

  it('seedReplayEvents marker carries recordId from evicted head when retained records lack one', () => {
    // Critical regression case: only the EVICTED records carry a
    // recordId. The retained suffix has no recordId-bearing events. The
    // pre-scan must still capture the evicted recordId so the marker
    // ships with a pagination anchor — otherwise the client has no way
    // to page the transcript backward.
    //
    // 日本語
    // 重大な回帰ケース: 「削除された」レコードだけが recordId を持ち、保持された末尾には recordId を
    // 持つイベントが無い。それでも事前走査（pre-scan）で削除されたレコードの recordId を拾い、
    // マーカーにページングのアンカーを付けなければならない — さもないとクライアントは
    // トランスクリプトを過去方向にページングする手段を持たない。
    const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 512 });
    const bus = new EventBus(100, undefined, engine);
    bus.seedReplayEvents([
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `old-${'x'.repeat(600)}` },
            _meta: { 'qwen.session.recordId': 'evicted-record' },
          },
        },
      },
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `new-${'y'.repeat(600)}` },
          },
        },
      },
    ]);
    const snapshot = bus.snapshotReplay()!;
    expect(snapshot.compactedTurns[0]?.type).toBe('history_truncated');
    expect(snapshot.compactedTurns[0]?.data).toMatchObject({
      truncatedEvents: 1,
      recordId: 'evicted-record',
    });
  });

  it('replay marker anchor is not advanced by post-seed ingest', () => {
    // Critical regression: seed with evicted + retained events carrying
    // distinct recordIds, then ingest a new turn boundary. The replay
    // marker must carry the eviction-time anchor (the retained window's
    // earliest recordId), NOT the post-ingest activeRecordId — otherwise
    // the client's `beforeRecordId` re-fetches records already displayed.
    //
    // 日本語
    // 重大な回帰: 異なる recordId を持つ削除対象・保持対象のイベントで seed し、その後新しいターン
    // 境界を取り込む。リプレイのマーカーは、取り込み後の activeRecordId ではなく、削除時点の
    // アンカー（保持ウィンドウ内で最も早い recordId）を持たなければならない — さもないと、
    // クライアントの `beforeRecordId` がすでに表示済みのレコードを再取得してしまう。
    const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 512 });
    const bus = new EventBus(100, undefined, engine);
    bus.seedReplayEvents([
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `old-${'x'.repeat(600)}` },
            _meta: { 'qwen.session.recordId': 'record-evicted' },
          },
        },
      },
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `new-${'y'.repeat(600)}` },
            _meta: { 'qwen.session.recordId': 'record-retained' },
          },
        },
      },
    ]);
    // Post-seed ingest advances activeRecordId past the eviction boundary.
    // seed 後の取り込みにより、activeRecordId は削除境界より先へ進む。
    engine.ingest({
      id: 10,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'post-seed' },
          _meta: { 'qwen.session.recordId': 'record-post-seed' },
        },
      },
    });
    engine.ingest({
      id: 11,
      v: 1,
      type: 'turn_complete',
      data: {},
    });

    const snapshot = bus.snapshotReplay()!;
    expect(snapshot.compactedTurns[0]?.type).toBe('history_truncated');
    // The replay marker carries the eviction-time anchor, not the
    // post-ingest 'record-post-seed'.
    // リプレイのマーカーは、取り込み後の 'record-post-seed' ではなく、削除時点のアンカーを持つ。
    expect(snapshot.compactedTurns[0]?.data).toMatchObject({
      recordId: 'record-retained',
    });
  });

  it('replay marker anchor is the first retained recordId, not the last overall', () => {
    // Critical regression (review): when the retained window holds
    // MULTIPLE recordIds, the anchor must be the FIRST retained one (the
    // eviction boundary). Anchoring on the last recordId across all seed
    // events — which a retained segment may carry — puts `beforeRecordId`
    // inside the retained window and re-fetches records the client
    // already displays, duplicating transcript blocks (prepend has no
    // dedup at the daemon boundary).
    //
    // 日本語
    // 重大な回帰（レビュー指摘）: 保持ウィンドウに「複数」の recordId がある場合、アンカーは保持された
    // うち「最初」のもの（削除境界）でなければならない。seed の全イベントを通した最後の recordId
    // （保持セグメントが持っている可能性がある）をアンカーにすると、`beforeRecordId` が保持ウィンドウの
    // 内側を指してしまい、クライアントがすでに表示しているレコードを再取得してトランスクリプトの
    // ブロックが重複する（先頭への追加にはデーモン側での重複排除が無い）。
    const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 900 });
    const bus = new EventBus(100, undefined, engine);
    const segment = (recordId: string, pad: string) => ({
      type: 'session_update' as const,
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `${pad}-${'z'.repeat(300)}` },
          _meta: { 'qwen.session.recordId': recordId },
        },
      },
    });
    // Three ~330B segments (total ~990 > 900): the first evicts, leaving
    // rec-B (first retained) and rec-C (last overall) in the window.
    // 約 330 バイトのセグメントが 3 つ（合計約 990 > 900）: 最初の 1 つが削除され、ウィンドウには
    // rec-B（保持されたうち最初）と rec-C（全体で最後）が残る。
    bus.seedReplayEvents([
      segment('rec-A', 'a'),
      segment('rec-B', 'b'),
      segment('rec-C', 'c'),
    ]);

    const snapshot = bus.snapshotReplay()!;
    expect(snapshot.compactedTurns[0]?.type).toBe('history_truncated');
    expect(snapshot.compactedTurns[0]?.data).toMatchObject({
      recordId: 'rec-B',
    });
  });

  it('seed pre-scans compactedTurns for recordId anchor', () => {
    // Suggestion regression: seed() must pre-scan compactedTurns for
    // recordIds (mirroring seedReplayEvents) so eviction doesn't lose
    // the only anchor.
    //
    // 日本語
    // 提案（Suggestion）由来の回帰テスト: seed() も（seedReplayEvents と同様に）compactedTurns を
    // 事前走査して recordId を拾わなければならない。そうしないと、削除によって唯一のアンカーが失われる。
    const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 512 });
    engine.seed({
      compactedTurns: [
        {
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `old-${'x'.repeat(600)}` },
              _meta: { 'qwen.session.recordId': 'seed-anchor' },
            },
          },
        },
        {
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `new-${'y'.repeat(600)}` },
            },
          },
        },
      ],
      lastEventId: 2,
    });

    const snap = engine.snapshot();
    expect(snap.compactedTurns[0]?.type).toBe('history_truncated');
    expect(snap.compactedTurns[0]?.data).toMatchObject({
      truncatedEvents: 1,
      recordId: 'seed-anchor',
    });
  });

  // 【補足】検証内容: seedReplayEvents() を再度呼ぶと、以前のリプレイ内容と削除状態（マーカー）を
  // 完全に置き換えること。id の採番は続きから（3）になる。
  it('seedReplayEvents replaces prior replay and truncation state', () => {
    const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 512 });
    const bus = new EventBus(100, undefined, engine);

    bus.seedReplayEvents([
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `old-${'x'.repeat(600)}` },
          },
        },
      },
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `drop-${'y'.repeat(600)}` },
          },
        },
      },
    ]);
    expect(bus.snapshotReplay()!.compactedTurns[0]?.type).toBe(
      'history_truncated',
    );

    bus.seedReplayEvents([
      {
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'fresh' },
          },
        },
      },
    ]);

    const snapshot = bus.snapshotReplay()!;
    expect(snapshot.lastEventId).toBe(3);
    expect(snapshot.liveJournal).toHaveLength(0);
    expect(snapshot.compactedTurns).toHaveLength(1);
    expect(snapshot.compactedTurns[0]?.type).toBe('session_update');
    expect(snapshot.compactedTurns[0]?.id).toBe(3);
    expect(extractTexts(snapshot.compactedTurns)).toEqual(['fresh']);
  });

  // 【補足】検証内容: 循環参照を含むイベントは JSON シリアライズでサイズを測れないが、例外を投げずに
  // 0 バイトとして扱い、stderr に診断ログ（eventBus.ts の logEventSizingFailed()）を出すこと。
  // process.stderr.write を spyOn で差し替えて出力内容を確認し、finally で元に戻している。
  it('seedReplayEvents treats event sizing failures as zero bytes', () => {
    const engine = new TurnBoundaryCompactionEngine({ maxReplayBytes: 1 });
    const bus = new EventBus(100, undefined, engine);
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    try {
      expect(() =>
        bus.seedReplayEvents([
          { type: 'seeded_misc', data: circular },
          {
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'tail' },
              },
            },
          },
        ]),
      ).not.toThrow();

      const snapshot = bus.snapshotReplay()!;
      expect(snapshot.compactedTurns[0]?.type).toBe('history_truncated');
      expect(extractTexts(snapshot.compactedTurns)).toEqual(['tail']);
      expect(snapshot.compactedTurns[0]?.data).toMatchObject({
        truncatedEvents: 1,
        retainedEvents: 1,
        maxBytes: 1,
      });
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'qwen serve: EventBus event sizing failed {"type":"seeded_misc"}',
        ),
      );
    } finally {
      stderrSpy.mockRestore();
    }
  });

  // 【補足】検証内容: 圧縮エンジン側の seedReplayEvents が例外を投げても、EventBus.seedReplayEvents()
  // は「決して例外を投げない」契約を守り、lastEventId は進むこと。ここではエンジンを vi.fn() で
  // 作った偽物（CompactionEngine インターフェースを満たすオブジェクト）に差し替えている。
  it('seedReplayEvents keeps its never-throws contract when the compaction seed path fails', () => {
    const engine = {
      ingest: vi.fn(),
      seedReplayEvents: vi.fn(() => {
        throw new Error('seed boom');
      }),
      snapshot: vi.fn(() => ({
        compactedTurns: [],
        liveJournal: [],
        lastEventId: 0,
      })),
      close: vi.fn(),
    };
    const bus = new EventBus(100, undefined, engine);

    expect(() =>
      bus.seedReplayEvents([{ type: 'session_update', data: {} }]),
    ).not.toThrow();
    expect(bus.lastEventId).toBe(1);
  });

  // 【補足】検証内容: bus.publish() 経由でもエンジンに ingest され、ターン完了後に畳み込まれること。
  // publish 時に EventBus が id と _meta.serverTimestamp を付与することも確認している。
  it('snapshotReplay returns compacted state after publish + turn_complete', () => {
    const engine = new TurnBoundaryCompactionEngine();
    const bus = new EventBus(100, undefined, engine);

    bus.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    });
    bus.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Hi' },
        },
      },
    });
    bus.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ' there' },
        },
      },
    });
    bus.publish({ type: 'turn_complete', data: { stopReason: 'end_turn' } });

    const snapshot = bus.snapshotReplay();
    expect(snapshot).toBeDefined();
    expect(snapshot!.lastEventId).toBe(4);
    expect(snapshot!.compactedTurns).toHaveLength(3);
    expect(snapshot!.liveJournal).toHaveLength(0);

    const mergedText = snapshot!.compactedTurns[1]!.data as {
      update: { content: { text: string } };
    };
    expect(mergedText.update.content.text).toBe('Hi there');
    expect(snapshot!.compactedTurns[1]!._meta?.['serverTimestamp']).toEqual(
      expect.any(Number),
    );
  });

  // 【補足】検証内容: 圧縮エンジンなしの EventBus では snapshotReplay() が undefined を返すこと。
  it('snapshotReplay returns undefined when no engine is configured', () => {
    const bus = new EventBus(100);
    bus.publish({ type: 'session_update', data: {} });
    expect(bus.snapshotReplay()).toBeUndefined();
  });

  // 【補足】検証内容: publish 経由でも、実行中ターンのチャンクがライブジャーナルでマージされること。
  it('liveJournal contains bounded replay events for incomplete turn', () => {
    const engine = new TurnBoundaryCompactionEngine();
    const bus = new EventBus(100, undefined, engine);

    bus.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'streaming' },
        },
      },
    });
    bus.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '...' },
        },
      },
    });

    const snapshot = bus.snapshotReplay()!;
    expect(snapshot.compactedTurns).toHaveLength(0);
    expect(snapshot.liveJournal).toHaveLength(1);
    expect(extractTexts(snapshot.liveJournal)).toEqual(['streaming...']);
    expect(snapshot.liveJournal[0]?.id).toBe(2);
    expect(snapshot.lastEventId).toBe(2);
  });

  // 【補足】検証内容: bus.close() でエンジンの close() も呼ばれ、保持していた状態が破棄されること。
  it('compaction engine is closed when bus closes', () => {
    const engine = new TurnBoundaryCompactionEngine();
    const bus = new EventBus(100, undefined, engine);

    bus.publish({
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'test' },
        },
      },
    });
    bus.close();

    const snapshot = engine.snapshot();
    expect(snapshot.compactedTurns).toHaveLength(0);
    expect(snapshot.liveJournal).toHaveLength(0);
  });
});

// 【補足】parentToolCallId を意識したテキストマージの検証（ターン完了時の畳み込み）。
// 複数のサブエージェントが並行してストリーミングすると、各チャンクは交互に届く。エンジンは
// 「(親 ID, 種類=テキスト/思考)」ごとのスロットに振り分けてマージするので、交互に届いても
// エージェントごとに正しく連結される。スロットの出力位置は、そのスロットが最初に作られた位置。
// 同じ親を持つ新しい tool_call が来ると、その親のテキスト/思考スロットは閉じられ（evict）、
// 以降のチャンクは新しいスロットに入る（ツールの前後で文章が分かれるように）。
describe('parentToolCallId-aware text merging', () => {
  type UpdatePayload = {
    update: {
      sessionUpdate: string;
      content: { text: string };
      _meta?: Record<string, unknown>;
    };
  };

  function getUpdate(event: BridgeEvent): UpdatePayload['update'] {
    return (event.data as UpdatePayload).update;
  }

  // 【補足】検証内容: A, B, A, B と交互に届いたテキストが、A と B それぞれに正しく連結されること。
  it('separates text chunks with different parentToolCallIds', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeTextChunkWithParent(1, 'Agent A says ', 'task-A'));
    engine.ingest(makeTextChunkWithParent(2, 'Agent B says ', 'task-B'));
    engine.ingest(makeTextChunkWithParent(3, 'hello', 'task-A'));
    engine.ingest(makeTextChunkWithParent(4, 'world', 'task-B'));
    engine.ingest(makeTurnComplete(5));

    const snap = engine.snapshot();
    const textEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_message_chunk',
    );
    expect(textEvents).toHaveLength(2);
    expect(getUpdate(textEvents[0]!).content.text).toBe('Agent A says hello');
    expect(getUpdate(textEvents[1]!).content.text).toBe('Agent B says world');
    expect(getUpdate(textEvents[0]!)._meta?.['parentToolCallId']).toBe(
      'task-A',
    );
    expect(getUpdate(textEvents[1]!)._meta?.['parentToolCallId']).toBe(
      'task-B',
    );
  });

  // 【補足】検証内容: 思考チャンクでも同様に、交互に届いたものが親ごとにマージされること。
  it('merges interleaved thought chunks with the same parentToolCallId', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeThoughtChunkWithParent(1, 'A thinks ', 'task-A'));
    engine.ingest(makeThoughtChunkWithParent(2, 'B thinks ', 'task-B'));
    engine.ingest(makeThoughtChunkWithParent(3, 'more', 'task-A'));
    engine.ingest(makeThoughtChunkWithParent(4, 'more', 'task-B'));
    engine.ingest(makeTurnComplete(5));

    const snap = engine.snapshot();
    const thoughtEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_thought_chunk',
    );
    expect(thoughtEvents).toHaveLength(2);
    expect(getUpdate(thoughtEvents[0]!).content.text).toBe('A thinks more');
    expect(getUpdate(thoughtEvents[1]!).content.text).toBe('B thinks more');
    expect(getUpdate(thoughtEvents[0]!)._meta?.['parentToolCallId']).toBe(
      'task-A',
    );
    expect(getUpdate(thoughtEvents[1]!)._meta?.['parentToolCallId']).toBe(
      'task-B',
    );
  });

  // 【補足】検証内容: 親を持たないトップレベル（メインエージェント）のテキストと、サブエージェントの
  // テキストはマージしないこと。間にサブエージェントの出力が挟まると、トップレベルも前後で分かれる。
  it('does not merge top-level text with subagent text', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeTextChunk(1, 'Top-level '));
    engine.ingest(makeTextChunkWithParent(2, 'subagent ', 'task-A'));
    engine.ingest(makeTextChunk(3, 'more top'));
    engine.ingest(makeTurnComplete(4));

    const snap = engine.snapshot();
    const textEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_message_chunk',
    );
    expect(textEvents).toHaveLength(3);
    expect(getUpdate(textEvents[0]!).content.text).toBe('Top-level ');
    expect(getUpdate(textEvents[1]!).content.text).toBe('subagent ');
    expect(getUpdate(textEvents[2]!).content.text).toBe('more top');
    expect(getUpdate(textEvents[0]!)._meta).toBeUndefined();
    expect(getUpdate(textEvents[1]!)._meta?.['parentToolCallId']).toBe(
      'task-A',
    );
    expect(getUpdate(textEvents[2]!)._meta).toBeUndefined();
  });

  // 【補足】検証内容: 同じサブエージェントでも、思考とテキストは別スロット（別イベント）になること。
  it('same subagent thought + text produce separate slots', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeThoughtChunkWithParent(1, 'thinking...', 'task-A'));
    engine.ingest(makeThoughtChunkWithParent(2, ' deeply', 'task-A'));
    engine.ingest(makeTextChunkWithParent(3, 'Answer: ', 'task-A'));
    engine.ingest(makeTextChunkWithParent(4, 'yes', 'task-A'));
    engine.ingest(makeTurnComplete(5));

    const snap = engine.snapshot();
    const sessionUpdates = snap.compactedTurns.filter(
      (e) => e.type === 'session_update',
    );
    expect(sessionUpdates).toHaveLength(2);

    const thought = sessionUpdates.find(
      (e) => getUpdate(e).sessionUpdate === 'agent_thought_chunk',
    )!;
    const text = sessionUpdates.find(
      (e) => getUpdate(e).sessionUpdate === 'agent_message_chunk',
    )!;
    expect(getUpdate(thought).content.text).toBe('thinking... deeply');
    expect(getUpdate(text).content.text).toBe('Answer: yes');
    expect(getUpdate(thought)._meta?.['parentToolCallId']).toBe('task-A');
    expect(getUpdate(text)._meta?.['parentToolCallId']).toBe('task-A');
  });

  // 【補足】検証内容: task-A 配下で新しいツールが始まると、task-A のテキストはツールの前後で
  // 別イベント（part1 / part2）に分かれること。
  it('same-parent tool call segments subagent text into separate slots', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeTextChunk(1, 'Before'));
    engine.ingest(makeTextChunkWithParent(2, 'sub-A part1', 'task-A'));
    // tool_call with parentToolCallId=task-A evicts task-A's text slot
    // parentToolCallId=task-A を持つ tool_call は、task-A のテキストスロットを閉じる（evict）
    engine.ingest({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc1',
          status: 'running',
          _meta: { parentToolCallId: 'task-A' },
        },
      },
    });
    engine.ingest(makeTextChunkWithParent(4, 'sub-A part2', 'task-A'));
    engine.ingest(makeTextChunk(5, 'After'));
    engine.ingest(makeTurnComplete(6));

    const snap = engine.snapshot();
    const textEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_message_chunk',
    );
    expect(textEvents).toHaveLength(4);
    expect(getUpdate(textEvents[0]!).content.text).toBe('Before');
    expect(getUpdate(textEvents[1]!).content.text).toBe('sub-A part1');
    expect(getUpdate(textEvents[2]!).content.text).toBe('sub-A part2');
    expect(getUpdate(textEvents[3]!).content.text).toBe('After');
    expect(getUpdate(textEvents[1]!)._meta?.['parentToolCallId']).toBe(
      'task-A',
    );
    expect(getUpdate(textEvents[2]!)._meta?.['parentToolCallId']).toBe(
      'task-A',
    );
  });

  // 【補足】検証内容: 親を持たない（別系統の）tool_call は、task-A のテキストスロットを閉じないこと。
  // 並行する他のエージェントのツール実行で、サブエージェントの文章が細切れにならないようにするため。
  it('non-parent tool call does not evict subagent text slots', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeTextChunkWithParent(1, 'sub-A', 'task-A'));
    // tool_call WITHOUT parentToolCallId should not evict task-A
    // parentToolCallId を持たない tool_call は task-A のスロットを閉じてはならない
    engine.ingest(makeToolCall(2, 'tc1', 'running'));
    engine.ingest(makeTextChunkWithParent(3, ' more', 'task-A'));
    engine.ingest(makeTurnComplete(4));

    const snap = engine.snapshot();
    const textEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_message_chunk',
    );
    expect(textEvents).toHaveLength(1);
    expect(getUpdate(textEvents[0]!).content.text).toBe('sub-A more');
    expect(getUpdate(textEvents[0]!)._meta?.['parentToolCallId']).toBe(
      'task-A',
    );
  });

  // 【補足】検証内容: 同じ親の tool_call は、テキストだけでなく思考スロットも閉じること。
  it('same-parent tool call evicts thought slots too', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeThoughtChunkWithParent(1, 'thought-before', 'task-A'));
    engine.ingest({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc1',
          status: 'running',
          _meta: { parentToolCallId: 'task-A' },
        },
      },
    });
    engine.ingest(makeThoughtChunkWithParent(3, 'thought-after', 'task-A'));
    engine.ingest(makeTurnComplete(4));

    const snap = engine.snapshot();
    const thoughtEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_thought_chunk',
    );
    expect(thoughtEvents).toHaveLength(2);
    expect(getUpdate(thoughtEvents[0]!).content.text).toBe('thought-before');
    expect(getUpdate(thoughtEvents[1]!).content.text).toBe('thought-after');
  });

  // 【補足】検証内容: サブエージェント A → メイン → メイン → A の順に届いた場合、A の 2 チャンクと
  // メインの 2 チャンクがそれぞれマージされ、出力順はスロットが作られた順（A が先）になること。
  it('[subA, main, main, subA] produces two merged events', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeTextChunkWithParent(1, 'A-start ', 'task-A'));
    engine.ingest(makeTextChunk(2, 'main-1 '));
    engine.ingest(makeTextChunk(3, 'main-2'));
    engine.ingest(makeTextChunkWithParent(4, 'A-end', 'task-A'));
    engine.ingest(makeTurnComplete(5));

    const snap = engine.snapshot();
    const textEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_message_chunk',
    );
    expect(textEvents).toHaveLength(2);
    expect(getUpdate(textEvents[0]!).content.text).toBe('A-start A-end');
    expect(getUpdate(textEvents[1]!).content.text).toBe('main-1 main-2');
    expect(getUpdate(textEvents[0]!)._meta?.['parentToolCallId']).toBe(
      'task-A',
    );
    expect(getUpdate(textEvents[1]!)._meta).toBeUndefined();
  });

  // 【補足】検証内容: 9 つのサブエージェントが 3 ラウンド交互に思考を出しても、各エージェントの
  // 思考が混ざらず（garbling しない）正しい順で連結されること。
  it('handles 9 parallel subagent thought streams without garbling', () => {
    const engine = new TurnBoundaryCompactionEngine();
    const subagents = Array.from({ length: 9 }, (_, i) => `task-${i}`);
    let eventId = 1;

    for (let round = 0; round < 3; round++) {
      for (const taskId of subagents) {
        engine.ingest(
          makeThoughtChunkWithParent(eventId++, `[${taskId}:${round}]`, taskId),
        );
      }
    }
    engine.ingest(makeTurnComplete(eventId));

    const snap = engine.snapshot();
    const thoughtEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_thought_chunk',
    );
    expect(thoughtEvents).toHaveLength(9);
    for (let i = 0; i < 9; i++) {
      const taskId = `task-${i}`;
      const update = getUpdate(thoughtEvents[i]!);
      expect(update.content.text).toBe(
        `[${taskId}:0][${taskId}:1][${taskId}:2]`,
      );
      expect(update._meta?.['parentToolCallId']).toBe(taskId);
    }
  });

  it('chunk without parentToolCallId separates from subagent chunk into top-level path', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeTextChunkWithParent(1, 'hello ', 'task-A'));
    engine.ingest({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'world' },
          _meta: { usage: { inputTokens: 100 } },
        },
      },
    });
    engine.ingest(makeTurnComplete(3));

    const snap = engine.snapshot();
    const textEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_message_chunk',
    );
    // The chunk without parentToolCallId goes to the top-level path,
    // so we get two separate events
    // parentToolCallId を持たないチャンクはトップレベルの経路に入るので、2 つの別イベントになる
    expect(textEvents).toHaveLength(2);
    expect(getUpdate(textEvents[0]!).content.text).toBe('hello ');
    expect(getUpdate(textEvents[0]!)._meta?.['parentToolCallId']).toBe(
      'task-A',
    );
    expect(getUpdate(textEvents[1]!).content.text).toBe('world');
  });

  // 【補足】検証内容: スロットを閉じるのは新しいツールの開始（tool_call）だけで、既存ツールの
  // 状態更新（tool_call_update）では閉じないこと。
  it('tool_call_update does not evict subagent text slots', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeTextChunkWithParent(1, 'part1', 'task-A'));
    // First tool_call creates the tool block — evicts task-A
    // 最初の tool_call はツールブロックを作る — task-A のスロットを閉じる
    engine.ingest({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc1',
          status: 'running',
          _meta: { parentToolCallId: 'task-A' },
        },
      },
    });
    engine.ingest(makeTextChunkWithParent(3, 'part2', 'task-A'));
    // tool_call_update is a status update, not a new tool — should NOT evict
    // tool_call_update は状態更新であって新しいツールではない — スロットを閉じてはならない
    engine.ingest({
      id: 4,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc1',
          status: 'completed',
          _meta: { parentToolCallId: 'task-A' },
        },
      },
    });
    engine.ingest(makeTextChunkWithParent(5, ' part3', 'task-A'));
    engine.ingest(makeTurnComplete(6));

    const snap = engine.snapshot();
    const textEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_message_chunk',
    );
    // part1 (evicted by tool_call), part2+part3 (merged, not evicted by update)
    // part1（tool_call で閉じられた）、part2+part3（マージ済み。update では閉じられない）
    expect(textEvents).toHaveLength(2);
    expect(getUpdate(textEvents[0]!).content.text).toBe('part1');
    expect(getUpdate(textEvents[1]!).content.text).toBe('part2 part3');
  });

  // 【補足】検証内容: マージ後の _meta は最後のチャンクのもの（lastMeta）を使うが、その中にも
  // parentToolCallId が残ること。次のテストは、1 チャンクだけでも parentToolCallId が出力に残ること。
  it('parentToolCallId survives in lastMeta through multi-chunk merge', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeTextChunkWithParent(1, 'hello ', 'task-A'));
    engine.ingest({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'world' },
          _meta: { parentToolCallId: 'task-A', usage: { inputTokens: 100 } },
        },
      },
    });
    engine.ingest(makeTurnComplete(3));

    const snap = engine.snapshot();
    const textEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_message_chunk',
    );
    expect(textEvents).toHaveLength(1);
    expect(getUpdate(textEvents[0]!).content.text).toBe('hello world');
    expect(getUpdate(textEvents[0]!)._meta?.['parentToolCallId']).toBe(
      'task-A',
    );
  });

  it('single subagent chunk preserves parentToolCallId in output', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeTextChunkWithParent(1, 'hello', 'task-A'));
    engine.ingest(makeTurnComplete(2));

    const snap = engine.snapshot();
    const textEvents = snap.compactedTurns.filter(
      (e) =>
        e.type === 'session_update' &&
        getUpdate(e).sessionUpdate === 'agent_message_chunk',
    );
    expect(textEvents).toHaveLength(1);
    expect(getUpdate(textEvents[0]!)._meta?.['parentToolCallId']).toBe(
      'task-A',
    );
  });
});

// 【補足】ターン帰属情報（どのプロンプト・どのクライアント・どのセッションに属するか）の保持を検証する。
// イベント直下の promptId / originatorClientId と data.sessionId は、マージ・畳み込みの後も
// 失われてはならない（クライアントが自分の送ったプロンプトへの応答かを判別するのに使う）。
// DAEMON-007 は対応する課題番号【推測】。
describe('turn attribution preservation (DAEMON-007)', () => {
  /**
   * Stamp top-level prompt/originator attribution and/or a `data.sessionId`
   * onto a factory-built event, mirroring what the bridge publishes.
   *
   * 日本語
   * ファクトリで作ったイベントに、トップレベルのプロンプト/送信元の帰属情報や `data.sessionId` を
   * 付与する。ブリッジが publish するイベントの形を再現している。
   * 【補足】元のイベントは変更せず、スプレッドでコピーした新しいオブジェクトを返す。
   */
  function withAttribution(
    event: BridgeEvent,
    attrs: {
      promptId?: string;
      originatorClientId?: string;
      sessionId?: string;
    },
  ): BridgeEvent {
    const out: BridgeEvent = { ...event };
    if (attrs.promptId !== undefined) out.promptId = attrs.promptId;
    if (attrs.originatorClientId !== undefined) {
      out.originatorClientId = attrs.originatorClientId;
    }
    if (attrs.sessionId !== undefined) {
      out.data = {
        sessionId: attrs.sessionId,
        ...(event.data as Record<string, unknown>),
      };
    }
    return out;
  }

  // 【補足】畳み込み済みイベントのうち、指定した sessionUpdate 種別のものだけを取り出すヘルパー。
  function compactedUpdates(
    engine: TurnBoundaryCompactionEngine,
    sessionUpdate: string,
  ): BridgeEvent[] {
    return engine
      .snapshot()
      .compactedTurns.filter(
        (e) =>
          e.type === 'session_update' &&
          (e.data as { update?: { sessionUpdate?: string } }).update
            ?.sessionUpdate === sessionUpdate,
      );
  }

  // 【補足】検証内容: マージしたテキストイベントに promptId / originatorClientId / data.sessionId が残ること。
  it('merged text event keeps top-level promptId/originatorClientId and data.sessionId', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(
      withAttribution(makeTextChunk(1, 'hello '), {
        promptId: 'p1',
        originatorClientId: 'client-a',
        sessionId: 's-1',
      }),
    );
    engine.ingest(
      withAttribution(makeTextChunk(2, 'world'), {
        promptId: 'p1',
        originatorClientId: 'client-a',
        sessionId: 's-1',
      }),
    );
    engine.ingest(makeTurnComplete(3));

    const [merged] = compactedUpdates(engine, 'agent_message_chunk');
    expect(merged).toBeDefined();
    expect(merged!.promptId).toBe('p1');
    expect(merged!.originatorClientId).toBe('client-a');
    expect((merged!.data as { sessionId?: string }).sessionId).toBe('s-1');
    expect(
      (merged!.data as { update: { content: { text: string } } }).update.content
        .text,
    ).toBe('hello world');
  });

  // 【補足】検証内容: ターン完了時の畳み込み（slots 経路）では、帰属情報が異なってもマージし、
  // 値は後勝ち（最新チャンクの値）になること。
  // 【補足】一方、liveJournal（実行中ターン）では promptId 等が異なるチャンクはマージしない
  // （上の 'does not merge across $name boundaries' を参照）。経路によって扱いが異なる点に注意。
  it('merged thought event keeps attribution, latest chunk wins', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(
      withAttribution(makeThoughtChunk(1, 'thinking '), {
        promptId: 'p1',
        sessionId: 's-1',
      }),
    );
    // Later chunk carries a fresher stamp — the merged event must carry it.
    // 後のチャンクがより新しい刻印（stamp）を持つ — マージ後のイベントはそれを持たなければならない。
    engine.ingest(
      withAttribution(makeThoughtChunk(2, 'harder'), {
        promptId: 'p2',
        originatorClientId: 'client-b',
        sessionId: 's-1',
      }),
    );
    engine.ingest(makeTurnComplete(3));

    const [merged] = compactedUpdates(engine, 'agent_thought_chunk');
    expect(merged!.promptId).toBe('p2');
    expect(merged!.originatorClientId).toBe('client-b');
    expect((merged!.data as { sessionId?: string }).sessionId).toBe('s-1');
  });

  // 【補足】検証内容: 後のチャンクに帰属情報が無い場合、以前の値を undefined で上書きせずに保つこと。
  it('keeps an earlier attribution when a later chunk carries none', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(
      withAttribution(makeTextChunk(1, 'a'), {
        promptId: 'p1',
        originatorClientId: 'client-a',
        sessionId: 's-1',
      }),
    );
    engine.ingest(makeTextChunk(2, 'b'));
    engine.ingest(makeTurnComplete(3));

    const [merged] = compactedUpdates(engine, 'agent_message_chunk');
    expect(merged!.promptId).toBe('p1');
    expect(merged!.originatorClientId).toBe('client-a');
    expect((merged!.data as { sessionId?: string }).sessionId).toBe('s-1');
  });

  it('merges turn fields independently when a later chunk carries only one', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(
      withAttribution(makeTextChunk(1, 'a'), {
        promptId: 'p1',
        originatorClientId: 'client-a',
      }),
    );
    // Second chunk carries only promptId — originatorClientId must survive
    // from the earlier capture (field-level merge, not atomic replacement).
    //
    // 日本語
    // 2 番目のチャンクは promptId だけを持つ — originatorClientId は以前に取り込んだ値が残らなければ
    // ならない（フィールド単位のマージであって、まとめて丸ごと置き換えるのではない）。
    engine.ingest(withAttribution(makeTextChunk(2, 'b'), { promptId: 'p2' }));
    engine.ingest(makeTurnComplete(3));

    const [merged] = compactedUpdates(engine, 'agent_message_chunk');
    expect(merged!.promptId).toBe('p2');
    expect(merged!.originatorClientId).toBe('client-a');
  });

  // 【補足】検証内容: サブエージェント（parentToolCallId あり）のマージ経路でもフィールド単位で
  // マージされること（promptId は以前の p1、originatorClientId は新しい client-b）。
  it('merges turn fields independently in the subagent path', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(
      withAttribution(makeTextChunkWithParent(1, 'sub ', 'task-A'), {
        promptId: 'p1',
        originatorClientId: 'client-a',
      }),
    );
    engine.ingest(
      withAttribution(makeTextChunkWithParent(2, 'agent', 'task-A'), {
        originatorClientId: 'client-b',
      }),
    );
    engine.ingest(makeTurnComplete(3));

    const [merged] = compactedUpdates(engine, 'agent_message_chunk');
    expect(merged!.promptId).toBe('p1');
    expect(merged!.originatorClientId).toBe('client-b');
  });

  // 【補足】検証内容: サブエージェントのマージ経路でも promptId と data.sessionId が保持されること。
  it('subagent (parentToolCallId) merge path also preserves attribution', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(
      withAttribution(makeTextChunkWithParent(1, 'sub ', 'task-A'), {
        promptId: 'p1',
        sessionId: 's-1',
      }),
    );
    engine.ingest(
      withAttribution(makeTextChunkWithParent(2, 'agent', 'task-A'), {
        promptId: 'p1',
        sessionId: 's-1',
      }),
    );
    engine.ingest(makeTurnComplete(3));

    const [merged] = compactedUpdates(engine, 'agent_message_chunk');
    expect(merged!.promptId).toBe('p1');
    expect((merged!.data as { sessionId?: string }).sessionId).toBe('s-1');
  });

  // 【補足】検証内容: ツール呼び出しの畳み込みでも帰属情報が保持され、最終状態（status: done）になること。
  // 次のテストは、更新側に帰属情報が無ければ開始時の値にフォールバックすること。
  it('folded tool_call keeps latest promptId/originatorClientId and data.sessionId', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(
      withAttribution(makeToolCall(1, 'tc1', 'running', { title: 'Read' }), {
        promptId: 'p1',
        originatorClientId: 'client-a',
        sessionId: 's-1',
      }),
    );
    engine.ingest(
      withAttribution(makeToolCallUpdate(2, 'tc1', 'done'), {
        promptId: 'p1',
        originatorClientId: 'client-a',
        sessionId: 's-1',
      }),
    );
    engine.ingest(makeTurnComplete(3));

    const [folded] = compactedUpdates(engine, 'tool_call');
    expect(folded!.promptId).toBe('p1');
    expect(folded!.originatorClientId).toBe('client-a');
    expect((folded!.data as { sessionId?: string }).sessionId).toBe('s-1');
    expect((folded!.data as { update: { status: string } }).update.status).toBe(
      'done',
    );
  });

  it('folded tool_call falls back to the existing stamp when the update carries none', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(
      withAttribution(makeToolCall(1, 'tc1', 'running'), {
        promptId: 'p1',
        originatorClientId: 'client-a',
      }),
    );
    engine.ingest(makeToolCallUpdate(2, 'tc1', 'done'));
    engine.ingest(makeTurnComplete(3));

    const [folded] = compactedUpdates(engine, 'tool_call');
    expect(folded!.promptId).toBe('p1');
    expect(folded!.originatorClientId).toBe('client-a');
  });

  // 【補足】検証内容: 元のイベントに帰属情報が無ければ、マージ・畳み込み後にもキー自体を作らないこと
  // （`'key' in obj` でプロパティの存在を確認。undefined 値のキーがあるだけでも JSON 出力が変わるため）。
  it('does not invent attribution fields when source events carry none', () => {
    const engine = new TurnBoundaryCompactionEngine();
    engine.ingest(makeTextChunk(1, 'hello '));
    engine.ingest(makeTextChunk(2, 'world'));
    engine.ingest(makeToolCall(3, 'tc1', 'running'));
    engine.ingest(makeToolCallUpdate(4, 'tc1', 'done'));
    engine.ingest(makeTurnComplete(5));

    const [mergedText] = compactedUpdates(engine, 'agent_message_chunk');
    expect('promptId' in mergedText!).toBe(false);
    expect('originatorClientId' in mergedText!).toBe(false);
    expect('sessionId' in (mergedText!.data as object)).toBe(false);

    const [folded] = compactedUpdates(engine, 'tool_call');
    expect('promptId' in folded!).toBe(false);
    expect('originatorClientId' in folded!).toBe(false);
    expect('sessionId' in (folded!.data as object)).toBe(false);
  });
});
