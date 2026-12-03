/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: transcript-replay.ts の再生マシン（createTranscriptReplayMachine）と、
// ライブ／再生共通の更新ビルダー（createTranscriptToolCallResultUpdate、createAgentRecordTranscriptUpdate 等）を検証する。
// 保存済みの会話記録（TranscriptRecordInput = JSONL の 1 行）を 1 件ずつ project() に渡し、得られる ACP の
// SessionUpdate（user_message_chunk / agent_message_chunk / tool_call / tool_call_update / plan / usage_update 等）
// の形・_meta の中身・ページ境界をまたぐ状態引き継ぎ（snapshot() → initialState）を確かめる。
// 主な観点: ユーザー表示テキストと添付の扱い、Goal（/goal）機能の状態カード、サブエージェントの識別子付与、
// ツール呼び出し id の重複・改名と結果の対応付け、ui_telemetry 由来のタイミングフレーム、巨大なツール結果の圧縮。
// 本番の呼び出し元: packages/cli/src/acp-integration/session/history-replayer.ts（session/load やページング再生）。
// ライブ送出側（packages/cli/src/acp-integration/session/emitters/*.ts）も同じビルダーを使うため、
// 「ライブと再生で同じ形になる」ことを確認するテストも含む。
import { describe, expect, it, vi } from 'vitest';
import { summarizeReplay } from './replay-summary.js';
import {
  createAgentRecordTranscriptUpdate,
  createTranscriptReplayMachine,
  createTranscriptToolCallResultUpdate,
  MISSING_TRANSCRIPT_TOOL_RESULT_MESSAGE,
  type TranscriptReplayStateV1,
} from './transcript-replay.js';
import type { TranscriptRecordInput } from '@qwen-code/qwen-code-core/transcriptRecords';
import {
  EVENT_API_ERROR,
  EVENT_API_RESPONSE,
  EVENT_TOOL_CALL,
} from '@qwen-code/qwen-code-core/telemetryConstants';
import {
  GOAL_PAUSE_REASON_COMMAND,
  type GoalRecord,
  type GoalStateCause,
} from '@qwen-code/qwen-code-core/goalWire';

// 【補足】Goal 機能（目標を与えてエージェントに自律的に作業を続けさせる /goal）のテスト用ゴール記録。
// revision・turnCount・activeTimeMs 等は、再生時の状態カード（goalStatus）に反映される値の確認に使う。
const GOAL: GoalRecord = {
  goalId: 'goal-1',
  revision: 3,
  objective: 'ship it',
  status: 'active',
  evidenceCursor: { recordId: 'record-0' },
  turnCount: 4,
  activeTimeMs: 2000,
  tokensUsed: 0,
  createdAt: 100,
  updatedAt: 200,
  lastReason: 'continuing',
};

// 【補足】最小限の会話記録（TranscriptRecordInput）を作るファクトリ。uuid と type（user/assistant/system 等）
// 以外は固定値で、overrides で必要なフィールドだけ上書きする。Partial<T> は T の全プロパティを省略可能にした型。
function record(
  uuid: string,
  type: TranscriptRecordInput['type'],
  overrides: Partial<TranscriptRecordInput> = {},
): TranscriptRecordInput {
  return {
    uuid,
    parentUuid: null,
    sessionId: 'session-1',
    timestamp: '2026-07-14T00:00:00.000Z',
    type,
    ...overrides,
  };
}

// 【補足】再生マシンに記録を 1 件投入し、出力（TranscriptReplayEmission）から update（SessionUpdate）だけを
// 配列にして返すヘルパー。project() は Iterable を返すので、スプレッド `[...]` で配列化している。
// ReturnType<typeof f> は「関数 f の戻り値の型」を取り出す TypeScript のユーティリティ型。
function updates(
  machine: ReturnType<typeof createTranscriptReplayMachine>,
  item: TranscriptRecordInput,
) {
  return [...machine.project(item)].map((emission) => emission.update);
}

// 【補足】Goal の状態変化を表す system 記録（subtype: 'goal_state'、v2 形式のペイロード）を作るヘルパー。
// cause は変化の理由（create / pause / clear / turn_finished / verifier_reject / checkpoint など）、
// goal が null ならゴールが消去された状態を表す。
function goalStateRecord(
  uuid: string,
  cause: GoalStateCause,
  goal: GoalRecord | null,
): TranscriptRecordInput {
  return record(uuid, 'system', {
    subtype: 'goal_state',
    systemPayload: {
      v: 2,
      cause,
      snapshot: { v: 2, activity: 'idle', goal },
    },
  });
}

// 【補足】スラッシュコマンドの結果記録（subtype: 'slash_command'、phase: 'result'）を作るヘルパー。
// outputHistoryItems に UI 履歴項目（assistant テキストや goal_status カード等）を任意個並べられる。
// 名前は goalCard だが、/export や /compress の結果記録の再現にも使い回している。
function goalCardRecord(
  uuid: string,
  ...items: ReadonlyArray<Record<string, unknown>>
): TranscriptRecordInput {
  return record(uuid, 'system', {
    subtype: 'slash_command',
    systemPayload: { phase: 'result', outputHistoryItems: items },
  });
}

describe('createTranscriptReplayMachine', () => {
  // 【補足】/export 等のスラッシュコマンド結果に付いた成果物記述子（sessionArtifacts）が、再生時の
  // agent_message_chunk の _meta にそのまま載ること（UI が成果物リンクを再表示できること）を確認する。
  it('replays exported artifact descriptors with the slash command result', () => {
    const sessionArtifacts = [
      {
        kind: 'html',
        storage: 'workspace',
        title: 'export.html',
        workspacePath: 'export.html',
      },
    ];
    const projected = updates(
      createTranscriptReplayMachine(),
      goalCardRecord('export-result', {
        type: 'assistant',
        text: 'Session exported to HTML: export.html',
        sessionArtifacts,
      }),
    );
    expect(projected).toEqual([
      expect.objectContaining({
        sessionUpdate: 'agent_message_chunk',
        _meta: expect.objectContaining({
          source: 'slash_command',
          sessionArtifacts,
        }),
      }),
    ]);
  });

  // 【補足】デーモン経由のプロンプトに付く daemonPromptId が、ユーザー記録から生成される全ブロック
  // （テキスト・画像・添付参照の 3 件）の _meta に promptId として載り、内部名 daemonPromptId は漏れないことを確認する。
  // UI はこの promptId でライブのプロンプトと再生されたプロンプトを同一視する。
  it('projects the daemon identity on every user block before a turn result', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      record('user-1', 'user', {
        daemonPromptId: 'daemon-prompt-1',
        message: {
          role: 'user',
          parts: [
            { text: 'model input' },
            { inlineData: { mimeType: 'image/png', data: 'AQID' } },
          ],
        },
        systemPayload: {
          displayText: 'visible input',
          hookContext: '',
          attachmentReferences: [
            {
              type: 'resource',
              attachmentId: 'notes.txt',
              mimeType: 'text/plain',
              size: 3,
            },
          ],
        },
      }),
    );
    expect(projected).toHaveLength(3);
    for (const update of projected) {
      expect(update.sessionUpdate).toBe('user_message_chunk');
      expect(update._meta).not.toHaveProperty('daemonPromptId');
      expect(update._meta).toMatchObject({
        promptId: 'daemon-prompt-1',
        qwenTranscript: { sourceRecordIds: ['user-1'] },
      });
    }
  });

  // 【補足】daemonPromptId を持たない古い記録では promptId を推測で作らない（誤った同一視を避ける）ことを確認する。
  it('does not infer a prompt identity for legacy user records', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      record('legacy', 'user', {
        message: { role: 'user', parts: [{ text: 'same prompt' }] },
      }),
    );
    expect(projected).toHaveLength(1);
    expect(projected[0]?._meta?.['promptId']).toBeUndefined();
  });

  // 【補足】バックグラウンドタスク（例: サブエージェント Explore）の通知ターンで生成された記録には
  // backgroundTurn 情報が全更新に付くが、次の通常記録には持ち越されない（状態が漏れない）ことを確認する。
  it('preserves background execution identity without leaking into the next record', () => {
    const machine = createTranscriptReplayMachine();
    const backgroundTurn = {
      turnId: 'notification-1',
      taskId: 'Explore-1',
      kind: 'agent',
      sourceTurnId: 'user-1',
      startedAt: 1000,
    };
    const backgroundRecord = {
      ...record('assistant-bg', 'assistant', {
        message: {
          role: 'model',
          parts: [{ text: 'result' }, { text: 'thought', thought: true }],
        },
      }),
      backgroundTurn,
    };
    const projected = updates(machine, backgroundRecord);
    expect(projected.length).toBeGreaterThan(0);
    for (const update of projected) {
      expect(update._meta?.['backgroundTurn']).toEqual(backgroundTurn);
    }
    const next = updates(
      machine,
      record('assistant-next', 'assistant', {
        message: { role: 'model', parts: [{ text: 'new response' }] },
      }),
    );
    expect(
      next.every((update) => update._meta?.['backgroundTurn'] === undefined),
    ).toBe(true);
  });

  // 【補足】background_task_completed（バックグラウンドタスク完了通知）の記録は、独立した 1 件のメッセージ
  // （qwenDiscreteMessage）として再生され、記録に付いていた無関係な backgroundTurn は付与されないことを確認する。
  // 完了通知を「自動実行されたターン」と誤認させないため。
  it('replays task completion as session status rather than an automatic execution', () => {
    const backgroundTask = {
      taskId: 'Explore-1',
      kind: 'agent',
      status: 'completed',
      fromSession: { sessionId: 'other-session', workspaceCwd: '/tmp/other' },
    };
    const item = {
      ...record('completed-1', 'system', {
        subtype: 'background_task_completed',
        systemPayload: { displayText: 'Explore completed', backgroundTask },
      }),
      backgroundTurn: {
        turnId: 'unrelated',
        taskId: 'other',
        kind: 'agent',
        startedAt: 1000,
      },
    };
    const projected = updates(createTranscriptReplayMachine(), item);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Explore completed' },
      _meta: {
        source: 'background_task_completed',
        qwenDiscreteMessage: true,
        backgroundTask,
      },
    });
    expect(projected[0]._meta?.['backgroundTurn']).toBeUndefined();
  });

  // 【補足】1 つの assistant 記録内のテキストパートに安定したセグメント id（`<記録id>:<パート番号>`）が付くこと。
  // 連続する通常テキストは最初のパートの id（:0）を共有し、思考（thought）パートに切り替わると新しい id（:2）になる。
  // UI はこの id で連続チャンクを 1 つの吹き出しにまとめる。
  it('stamps stable segment identity across replayed text parts', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      record('assistant-1', 'assistant', {
        message: {
          role: 'model',
          parts: [
            { text: 'first' },
            { text: 'second' },
            { text: 'thinking', thought: true },
          ],
        },
      }),
    );
    const segmentIds = projected.map(
      (update) =>
        (
          update._meta as
            | { qwenTranscript?: { segmentId?: string } }
            | undefined
        )?.qwenTranscript?.segmentId,
    );

    expect(segmentIds).toEqual([
      'assistant-1:0',
      'assistant-1:0',
      'assistant-1:2',
    ]);
  });

  // 【補足】他エージェントからの返信（subtype: 'agent_message'）は、モデル向けの `<agent_message …>` 封筒テキストではなく
  // displayText を本文とし、作者（author）・runId・status 等を qwenAgentMessage メタに載せた agent_message_chunk になること。
  // さらに、ライブ送出用の createAgentRecordTranscriptUpdate() の結果と完全に一致する（ライブ＝再生）ことも確認する。
  it('replays an agent_message record as an authored assistant message', () => {
    const payload = {
      displayText: 'Fixed the parser.',
      author: { agentId: 'agent-1', name: 'claude-B', color: '#f80' },
      runId: 'run-7',
      status: 'completed',
      totalTokens: 1200,
    };
    const projected = updates(
      createTranscriptReplayMachine(),
      record('agent-rec-1', 'user', {
        subtype: 'agent_message',
        message: {
          role: 'user',
          parts: [{ text: '<agent_message from="claude-B">…' }],
        },
        systemPayload: payload,
      }),
    );

    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Fixed the parser.' },
      _meta: {
        source: 'agent_message',
        qwenDiscreteMessage: true,
        qwenAgentMessage: {
          kind: 'agent_message',
          author: { agentId: 'agent-1', name: 'claude-B', color: '#f80' },
          runId: 'run-7',
          status: 'completed',
          totalTokens: 1200,
        },
        qwenTranscript: {
          segmentId: 'agent:run-7',
          sourceRecordIds: ['agent-rec-1'],
        },
      },
    });
    // Live emission uses the same helper, so it equals the replay.
    // ライブ送出も同じヘルパーを使うので、再生結果と等しくなる。
    expect(
      createAgentRecordTranscriptUpdate({
        recordId: 'agent-rec-1',
        subtype: 'agent_message',
        payload,
        timestamp: '2026-07-14T00:00:00.000Z',
      }),
    ).toEqual(projected[0]);
  });

  // 【補足】作者情報の memberSquadName（メンバーとして返信したスクワッド＝エージェントのグループ名）が欠けずに残ることを確認する。
  it('keeps the squad a member reply answered for on its author', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      record('agent-rec-2', 'user', {
        subtype: 'agent_message',
        message: {
          role: 'user',
          parts: [{ text: '<agent_message from="alice">…' }],
        },
        systemPayload: {
          displayText: 'Fixed in auth.ts.',
          author: {
            agentId: 'ag_alice',
            name: 'alice',
            memberSquadName: 'crew',
          },
          runId: 'run-8',
          status: 'completed',
        },
      }),
    );
    const meta = projected[0]?._meta as
      | { qwenAgentMessage?: { author?: Record<string, unknown> } }
      | undefined;
    expect(meta?.qwenAgentMessage?.author).toEqual({
      agentId: 'ag_alice',
      name: 'alice',
      memberSquadName: 'crew',
    });
  });

  // 【補足】他エージェントへのメンション（subtype: 'agent_mention'）は、封筒テキストではなく displayText を本文とする
  // user_message_chunk として再生され、メンション先 id と専用のセグメント id（mention:<記録id>）が付くこと。
  it('replays an agent_mention record as a user message, not the envelope', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      record('mention-rec-1', 'user', {
        subtype: 'agent_mention',
        message: {
          role: 'user',
          parts: [{ text: '<agent_mention to="claude-B">…' }],
        },
        systemPayload: {
          displayText: '@claude-B look at this',
          mentionedAgentIds: ['agent-1'],
        },
      }),
    );

    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '@claude-B look at this' },
      _meta: {
        source: 'agent_mention',
        qwenAgentMessage: {
          kind: 'agent_mention',
          mentionedAgentIds: ['agent-1'],
        },
        qwenTranscript: {
          segmentId: 'mention:mention-rec-1',
          sourceRecordIds: ['mention-rec-1'],
        },
      },
    });
  });

  // 【補足】/send で送ったメッセージの宛先（sentTo）が再生メタに載ること。既知のフィールド（sessionId・workspaceCwd・title）
  // だけをコピーして余計なキー（extra）は捨て、必須項目が欠けた不正な宛先は丸ごと落とすことを確認する。
  it('replays where a /send message went, dropping a malformed target', () => {
    const mention = (id: string, sentTo: unknown) =>
      updates(
        createTranscriptReplayMachine(),
        record(id, 'user', {
          subtype: 'agent_mention',
          message: { role: 'user', parts: [{ text: '<sent-message>…' }] },
          systemPayload: {
            displayText: 'look at this',
            mentionedAgentIds: [],
            sentTo,
          },
        }),
      )[0]!._meta as { qwenAgentMessage: Record<string, unknown> };

    expect(
      mention('sent-1', {
        sessionId: 'kid',
        workspaceCwd: '/work/b',
        title: 'Kid',
        extra: 1,
      }).qwenAgentMessage,
    ).toEqual({
      kind: 'agent_mention',
      mentionedAgentIds: [],
      sentTo: { sessionId: 'kid', workspaceCwd: '/work/b', title: 'Kid' },
    });
    expect(mention('sent-2', { sessionId: 'kid' }).qwenAgentMessage).toEqual({
      kind: 'agent_mention',
      mentionedAgentIds: [],
    });
  });

  // 【補足】ツール結果更新の resultPreviewText（安全に表示できるプレビュー）には表示用の contentPrefix だけが入り、
  // モデルに返した生の関数応答（message: 'Visible result'）は _meta のどこにも含まれないことを確認する。
  it('keeps raw function responses out of the safe result preview', () => {
    const update = createTranscriptToolCallResultUpdate({
      toolName: 'read',
      callId: 'read-1',
      success: true,
      contentPrefix: [
        {
          type: 'content',
          content: { type: 'text', text: 'Visible prefix' },
        },
      ],
      message: [{ text: 'Visible result' }],
    });

    expect(update._meta).toMatchObject({
      qwenTranscript: {
        resultPreviewText: 'Visible prefix',
      },
    });
    expect(JSON.stringify(update._meta)).not.toContain('Visible result');
  });

  // 【補足】Goal ランタイムが内部的にモデルへ送る継続プロンプト（subtype: 'goal_runtime'）は、ユーザーが打った発言ではないので
  // 再生しない（出力 0 件）ことを確認する。
  it('does not replay internal Goal runtime prompts as user messages', () => {
    expect(
      updates(
        createTranscriptReplayMachine(),
        record('goal-runtime', 'user', {
          subtype: 'goal_runtime',
          message: { role: 'user', parts: [{ text: 'Continue working.' }] },
        }),
      ),
    ).toEqual([]);
  });

  // 【補足】ユーザーが起こした Goal 操作（create）は `/goal <目標>` というユーザー発言として再生され、
  // 元の記録 id（qwen.session.recordId）が付くことを確認する。
  it('replays user-initiated Goal controls as user messages', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      goalStateRecord('goal-create', 'create', GOAL),
    );

    expect(projected[0]).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: `/goal ${GOAL.objective}` },
      _meta: {
        source: 'goal_control',
        'qwen.session.recordId': 'goal-create',
      },
    });
  });

  it('replays only a typed pause as the user typing it', () => {
    // The runtime writes `pause` records of its own (the no-progress bound
    // stops an idle Goal with nobody at the keyboard). Replaying those as a
    // `/goal pause` the user typed would attribute the stop to the person
    // who was away; the paused card that follows carries the reason.
    // 日本語
    // ランタイムは自前で `pause` 記録を書くことがある（進捗のない状態が続くと、誰もキーボードの前にいないまま
    // アイドルの Goal を止める）。それを利用者が打った `/goal pause` として再生すると、席を外していた人が止めたことに
    // なってしまう。続く一時停止カードが理由を伝える。
    // 【補足】lastReason が GOAL_PAUSE_REASON_COMMAND（コマンドによる停止）のときだけユーザー発言 + カードの 2 件、
    // 自律停止ならカード 1 件、理由を持たない古い記録は従来どおりユーザー発言として再生されることを確認する。
    const typed = updates(
      createTranscriptReplayMachine(),
      goalStateRecord('goal-pause-typed', 'pause', {
        ...GOAL,
        status: 'paused',
        lastReason: GOAL_PAUSE_REASON_COMMAND,
      }),
    );
    expect(typed).toHaveLength(2);
    expect(typed[0]).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '/goal pause' },
      _meta: { source: 'goal_control' },
    });

    const autonomous = updates(
      createTranscriptReplayMachine(),
      goalStateRecord('goal-pause-idle', 'pause', {
        ...GOAL,
        status: 'paused',
        lastReason:
          'Three Goal turns in a row recorded nothing to judge and no proposal.',
      }),
    );
    expect(autonomous).toHaveLength(1);
    expect(autonomous[0]).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      _meta: {
        goalStatus: { kind: 'paused' },
        'qwen.session.recordId': 'goal-pause-idle',
      },
    });

    // A record from before pauses carried reasons keeps its projection.
    // 一時停止が理由を持つようになる前の記録は、従来の変換結果を保つ。
    // 【補足】`const { lastReason: _reason, ...unreasoned } = GOAL;` は分割代入で lastReason を取り除いた残りを作る書き方。
    const { lastReason: _reason, ...unreasoned } = GOAL;
    const legacy = updates(
      createTranscriptReplayMachine(),
      goalStateRecord('goal-pause-legacy', 'pause', {
        ...unreasoned,
        status: 'paused',
      }),
    );
    expect(legacy[0]).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '/goal pause' },
    });
  });

  // 【補足】goal_state 記録の 2 件目（状態カード）の _meta に、v2 形式のスナップショット goalState と、
  // UI 表示用の goalStatus（kind: 'set'）が載ることを確認する。
  it('projects goal_state through v2-first metadata', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      goalStateRecord('goal-create', 'create', GOAL),
    );

    expect(projected).toHaveLength(2);
    expect(projected[1]?._meta).toMatchObject({
      goalState: { v: 2, goal: GOAL, activity: 'idle' },
      goalStatus: { kind: 'set', condition: GOAL.objective },
      'qwen.session.recordId': 'goal-create',
    });
  });

  // 【補足】ページング再生で、1 ページ目のマシンの snapshot() を 2 ページ目の initialState に渡すと、
  // 前ページのゴール（目標文）を覚えているため、clear 記録から「どの目標が消去されたか」入りの cleared カードを作れることを確認する。
  it('tracks Goal state across replay pages', () => {
    const first = createTranscriptReplayMachine();
    updates(first, goalStateRecord('goal-create', 'create', GOAL));
    const second = createTranscriptReplayMachine({
      initialState: first.snapshot(),
    });

    const projected = updates(
      second,
      goalStateRecord('goal-clear', 'clear', null),
    );

    expect(projected[1]?._meta).toMatchObject({
      goalState: { v: 2, goal: null, activity: 'idle' },
      goalStatus: { kind: 'cleared', condition: GOAL.objective },
      'qwen.session.recordId': 'goal-clear',
    });
  });

  // 【補足】旧形式（slash_command 結果内の goal_status カード）の paused カードもそのまま再生され、
  // 最新カードが set のまま取り残されないことを確認する。
  it('replays a legacy paused goal card instead of leaving the set card newest', () => {
    const machine = createTranscriptReplayMachine();
    expect(
      updates(
        machine,
        goalCardRecord('goal-set', {
          type: 'goal_status',
          kind: 'set',
          condition: GOAL.objective,
        }),
      ),
    ).toHaveLength(1);

    const projected = updates(
      machine,
      goalCardRecord('goal-paused', {
        type: 'goal_status',
        kind: 'paused',
        condition: GOAL.objective,
        iterations: 4,
        lastReason: 'paused by the user',
      }),
    );

    expect(projected).toHaveLength(1);
    expect(projected[0]?._meta).toMatchObject({
      goalStatus: {
        kind: 'paused',
        condition: GOAL.objective,
        iterations: 4,
        lastReason: 'paused by the user',
      },
    });
  });

  // 【補足】完了（complete）した goal_state は achieved カードを 1 枚だけ出し、反復回数・所要時間を載せ、
  // 重複する goalTerminal メタは付けないことを確認する。
  it('emits one achieved card for a terminal goal_state, with no terminal twin', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      goalStateRecord('goal-complete', 'complete', {
        ...GOAL,
        status: 'complete',
      }),
    );

    expect(projected[0]?._meta).toMatchObject({
      goalStatus: {
        kind: 'achieved',
        condition: GOAL.objective,
        iterations: GOAL.turnCount,
        durationMs: GOAL.activeTimeMs,
      },
    });
    expect(projected[0]?._meta).not.toHaveProperty('goalTerminal');
  });

  // 【補足】/compress（コンテキスト圧縮）の結果に記録された contextCompression ペイロード（圧縮前後のトークン数等）が
  // 再生メタに戻ること。本文の改行がマークダウンの強制改行（行末スペース 2 つ + \n）に変換されることも確認している。
  it('carries a recorded compression payload back through replay', () => {
    const contextCompression = {
      phase: 'done',
      originalTokenCount: 200,
      newTokenCount: 100,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: true,
    };
    const projected = updates(
      createTranscriptReplayMachine(),
      goalCardRecord('compress-1', {
        type: 'assistant',
        text: 'Compressing context...\nContext compressed (200 -> ~100).',
        contextCompression,
      }),
    );

    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: 'Compressing context...  \nContext compressed (200 -> ~100).',
      },
    });
    expect(projected[0]?._meta).toMatchObject({
      source: 'slash_command',
      contextCompression,
    });
  });

  // 【補足】圧縮指示の切り詰め注記（contextCompressionNotice）と圧縮結果（contextCompression）が、
  // 別々の更新に別々のキーで載ることを確認する。注記側に contextCompression や qwenDiscreteMessage が混入しないこと。
  it('replays a recorded notice on its own key', () => {
    const notice = { phase: 'notice', instructionsLimit: 2000 };
    const projected = updates(
      createTranscriptReplayMachine(),
      goalCardRecord(
        'compress-notice-1',
        {
          type: 'assistant',
          text: 'Compression instructions were truncated to 2000 characters.\n',
          contextCompressionNotice: notice,
        },
        {
          type: 'assistant',
          text: 'Context compressed (200 -> 100).',
          contextCompression: {
            phase: 'done',
            originalTokenCount: 200,
            newTokenCount: 100,
          },
        },
      ),
    );

    // Both keys replay exactly as recorded, so the folded block keeps the note
    // beside the result without borrowing a marker other clients interpret.
    // 日本語
    // 両方のキーが記録どおりに再生されるので、折りたたまれたブロックは結果の横に注記を保ち、
    // 他のクライアントが解釈するマーカー（qwenDiscreteMessage 等）を借用せずに済む。
    expect(projected).toHaveLength(2);
    expect(projected[0]?._meta).toMatchObject({
      source: 'slash_command',
      contextCompressionNotice: notice,
    });
    expect(projected[0]?._meta).not.toHaveProperty('qwenDiscreteMessage');
    expect(projected[0]?._meta).not.toHaveProperty('contextCompression');
    expect(
      projected
        .map((update) =>
          update.sessionUpdate === 'agent_message_chunk' &&
          update.content.type === 'text'
            ? update.content.text
            : '',
        )
        .join(''),
    ).toBe(
      'Compression instructions were truncated to 2000 characters.  \nContext compressed (200 -> 100).',
    );
    expect(projected[1]?._meta).toMatchObject({
      source: 'slash_command',
      contextCompression: { phase: 'done' },
    });
  });

  // 【補足】圧縮ペイロードを持たない普通のスラッシュコマンド結果には contextCompression を付けないことを確認する。
  it('keeps a slash-command record without a compression payload unchanged', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      goalCardRecord('command-1', { type: 'assistant', text: 'Plain output.' }),
    );

    expect(projected[0]?._meta).not.toHaveProperty('contextCompression');
  });

  // 【補足】Goal の「帳簿付け（bookkeeping）」のための goal_state 記録（checkpoint や、直前と同形の verifier_reject の再コミット）
  // は UI に意味のある変化がないので再生しない（出力 0 件）が、内部状態は最新値に更新されることを確認する。
  // 手順: create（2 件）→ turn_finished（1 件）→ checkpoint（0 件）→ 本物の verifier_reject（1 件）→ 同形の再コミット（0 件）。
  it('skips checkpoint bookkeeping goal_state records during replay', () => {
    const machine = createTranscriptReplayMachine();

    expect(
      updates(machine, goalStateRecord('goal-create', 'create', GOAL)),
    ).toHaveLength(2);

    const turned: GoalRecord = {
      ...GOAL,
      turnCount: GOAL.turnCount + 1,
      activeTimeMs: 2100,
      tokensUsed: 0,
      updatedAt: 300,
    };
    expect(
      updates(machine, goalStateRecord('goal-turn', 'turn_finished', turned)),
    ).toHaveLength(1);

    // As a build that still compressed evidence into checkpoints journaled
    // it: the parser accepts the old key and leaves it behind.
    // 日本語
    // 証拠をまだチェックポイントへ圧縮していたビルドが書いた形: パーサーは古いキー（evidenceCheckpoint）を受け入れ、
    // 状態には残さない（最後の toEqual(parsed) で evidenceCheckpoint が取り除かれていることを確認）。
    const checkpointed: GoalRecord & { evidenceCheckpoint: unknown } = {
      ...turned,
      evidenceCursor: { recordId: 'checkpoint-1' },
      evidenceCheckpoint: {
        checkpointId: 'checkpoint-1',
        createdAt: 350,
        claims: [
          {
            id: 'checkpoint-1:1',
            proofKind: 'delivered_output',
            claim: 'The result was delivered.',
            sourceRefs: ['assistant-1'],
          },
        ],
      },
      activeTimeMs: 2500,
      tokensUsed: 0,
      updatedAt: 400,
    };
    expect(
      updates(
        machine,
        goalStateRecord('goal-checkpoint', 'checkpoint', checkpointed),
      ),
    ).toEqual([]);

    const rejected = {
      ...checkpointed,
      lastReason: 'More work remains',
    };
    expect(
      updates(
        machine,
        goalStateRecord('goal-reject', 'verifier_reject', rejected),
      ),
    ).toHaveLength(1);

    const recommitted = {
      ...rejected,
      activeTimeMs: 2900,
      tokensUsed: 0,
      updatedAt: 500,
    };
    expect(
      updates(
        machine,
        goalStateRecord(
          'goal-reject-checkpoint',
          'verifier_reject',
          recommitted,
        ),
      ),
    ).toEqual([]);

    const { evidenceCheckpoint: _legacy, ...parsed } = recommitted;
    expect(machine.snapshot().goalState?.goal).toEqual(parsed);
  });

  // 【補足】直前の原因（goalCause）が snapshot() に保存されるので、本物の却下と帳簿付けの再コミットの間で
  // ページが分かれても、2 ページ目のマシンが再コミットを帳簿付けとして正しく抑止できることを確認する。
  it('persists goalCause so bookkeeping suppression survives a page boundary', () => {
    const first = createTranscriptReplayMachine();
    updates(first, goalStateRecord('goal-create', 'create', GOAL));
    const turned: GoalRecord = {
      ...GOAL,
      turnCount: GOAL.turnCount + 1,
      activeTimeMs: 2100,
      tokensUsed: 0,
      updatedAt: 300,
    };
    updates(first, goalStateRecord('goal-turn', 'turn_finished', turned));
    const rejected: GoalRecord = {
      ...turned,
      lastReason: 'More work remains',
      activeTimeMs: 2200,
      tokensUsed: 0,
      updatedAt: 310,
    };
    expect(
      updates(
        first,
        goalStateRecord('goal-reject', 'verifier_reject', rejected),
      ),
    ).toHaveLength(1);

    const state = first.snapshot();
    expect(state.goalCause).toBe('verifier_reject');

    // A page boundary falls between the genuine rejection and the
    // shape-equal bookkeeping re-commit; the second machine must still
    // recognize the re-commit as bookkeeping.
    // 日本語
    // 本物の却下と、同じ形の帳簿付け再コミットとの間にページ境界がある。2 つ目のマシンもその再コミットを
    // 帳簿付けとして認識しなければならない。
    const second = createTranscriptReplayMachine({ initialState: state });
    const recommitted: GoalRecord = {
      ...rejected,
      activeTimeMs: 2300,
      tokensUsed: 0,
      updatedAt: 320,
    };
    expect(
      updates(
        second,
        goalStateRecord(
          'goal-reject-checkpoint',
          'verifier_reject',
          recommitted,
        ),
      ),
    ).toEqual([]);
    expect(second.snapshot().goalState?.goal).toEqual(recommitted);
  });

  // 【補足】形が直前の記録と同じでも、原因が本物の却下（直前が turn_finished）なら表示し続けることを確認する。
  // 「同形なら抑止」とだけ判定すると、空ターンの後の 2 回目の却下が消えてしまうため、原因の並びで判定している。
  it('emits a repeated verifier rejection that follows an empty turn', () => {
    const machine = createTranscriptReplayMachine();

    expect(
      updates(machine, goalStateRecord('goal-create', 'create', GOAL)),
    ).toHaveLength(2);

    const turnedOnce: GoalRecord = {
      ...GOAL,
      turnCount: GOAL.turnCount + 1,
      activeTimeMs: 2100,
      tokensUsed: 0,
      updatedAt: 300,
    };
    expect(
      updates(
        machine,
        goalStateRecord('goal-turn-1', 'turn_finished', turnedOnce),
      ),
    ).toHaveLength(1);

    const rejectedOnce: GoalRecord = {
      ...turnedOnce,
      lastReason: 'More work remains',
      activeTimeMs: 2200,
      tokensUsed: 0,
      updatedAt: 310,
    };
    expect(
      updates(
        machine,
        goalStateRecord('goal-reject-1', 'verifier_reject', rejectedOnce),
      ),
    ).toHaveLength(1);

    const turnedTwice: GoalRecord = {
      ...rejectedOnce,
      turnCount: GOAL.turnCount + 2,
      activeTimeMs: 2300,
      tokensUsed: 0,
      updatedAt: 320,
    };
    expect(
      updates(
        machine,
        goalStateRecord('goal-turn-2', 'turn_finished', turnedTwice),
      ),
    ).toHaveLength(1);

    // Shape-equal to the preceding turn_finished record, but its cause is a
    // genuine rejection, not checkpoint bookkeeping — it must stay visible.
    // 日本語
    // 直前の turn_finished 記録と同じ形だが、原因は本物の却下であり、チェックポイントの帳簿付けではない — 表示されたままでなければならない。
    const rejectedTwice: GoalRecord = {
      ...turnedTwice,
      activeTimeMs: 2400,
      tokensUsed: 0,
      updatedAt: 330,
    };
    expect(
      updates(
        machine,
        goalStateRecord('goal-reject-2', 'verifier_reject', rejectedTwice),
      ),
    ).toHaveLength(1);

    const recommitted: GoalRecord = {
      ...rejectedTwice,
      activeTimeMs: 2500,
      tokensUsed: 0,
      updatedAt: 340,
    };
    expect(
      updates(
        machine,
        goalStateRecord(
          'goal-reject-2-checkpoint',
          'verifier_reject',
          recommitted,
        ),
      ),
    ).toEqual([]);

    expect(machine.snapshot().goalState?.goal).toEqual(recommitted);
  });

  // 【補足】agent_session_ready（サブエージェントのセッション準備完了通知）の不正ペイロード一覧。
  // 各ケースで出力 0 件、かつ onDiagnostic に malformed_agent_session_ready が 1 回だけ通知されることを確認する（%j は JSON 表記でテスト名に埋め込む）。
  it.each([
    undefined,
    null,
    'invalid',
    {},
    { callId: '', subagentSessionReady: true },
    { callId: 1, subagentSessionReady: true },
    { callId: 'agent-1', subagentSessionReady: 'false' },
  ])('reports and skips malformed readiness payload %j', (systemPayload) => {
    const onDiagnostic = vi.fn();
    const machine = createTranscriptReplayMachine({ onDiagnostic });
    expect(
      updates(
        machine,
        record('ready-malformed', 'system', {
          subtype: 'agent_session_ready',
          systemPayload,
        }),
      ),
    ).toEqual([]);
    expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        code: 'malformed_agent_session_ready',
        recordId: 'ready-malformed',
        path: 'systemPayload',
      }),
    );
  });

  // 【補足】対応する Agent ツール呼び出し（functionCall id: 'agent-1'）の後に来た正しい準備完了通知は、
  // そのツール呼び出しへの tool_call_update（_meta.subagentSessionReady 付き）として再生され、診断は出ないことを確認する。
  it.each([false, true])(
    'replays valid readiness %s without a diagnostic',
    (subagentSessionReady) => {
      const onDiagnostic = vi.fn();
      const machine = createTranscriptReplayMachine({ onDiagnostic });
      updates(
        machine,
        record('start', 'assistant', {
          message: {
            role: 'model',
            parts: [
              { functionCall: { id: 'agent-1', name: 'agent', args: {} } },
            ],
          },
        }),
      );
      expect(
        updates(
          machine,
          record('ready', 'system', {
            subtype: 'agent_session_ready',
            systemPayload: { callId: 'agent-1', subagentSessionReady },
          }),
        ),
      ).toEqual([
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'agent-1',
          _meta: expect.objectContaining({ subagentSessionReady }),
        }),
      ]);
      expect(onDiagnostic).not.toHaveBeenCalled();
    },
  );

  // 【補足】対応するツール開始が無い準備完了通知は孤児（orphan）として捨て、orphan_agent_session_ready 診断を出すことを確認する。
  it.each([false, true])(
    'reports and skips readiness %s without a matching tool start',
    (subagentSessionReady) => {
      const onDiagnostic = vi.fn();
      const machine = createTranscriptReplayMachine({ onDiagnostic });
      expect(
        updates(
          machine,
          record('orphan-ready', 'system', {
            subtype: 'agent_session_ready',
            systemPayload: { callId: 'missing-start', subagentSessionReady },
          }),
        ),
      ).toEqual([]);
      expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          code: 'orphan_agent_session_ready',
          recordId: 'orphan-ready',
          path: 'systemPayload.callId',
        }),
      );
    },
  );

  // 【補足】不正な goal_state（記録される goal_state のスナップショットは activity: 'idle' でなければならず、
  // core の parseGoalStateRecordPayloadV2() が 'running' を拒否する）は再生せず malformed_goal_state 診断を出すことを確認する。
  it('reports and skips a malformed goal_state record', () => {
    const onDiagnostic = vi.fn();
    const machine = createTranscriptReplayMachine({ onDiagnostic });
    const malformed = record('goal-malformed', 'system', {
      subtype: 'goal_state',
      systemPayload: {
        v: 2,
        cause: 'create',
        snapshot: { v: 2, activity: 'running', goal: GOAL },
      },
    });

    expect(updates(machine, malformed)).toEqual([]);
    expect(onDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'malformed_goal_state',
        recordId: 'goal-malformed',
        path: 'systemPayload',
      }),
    );
  });

  // 【補足】バックグラウンドタスクの通知記録（subtype: 'notification'）は、モデル向けの `<task-notification />` ではなく
  // displayText を本文とし、source: 'background_notification' と backgroundTask 情報付きの独立メッセージとして再生されることを確認する。
  it('preserves task notification metadata during replay', () => {
    const machine = createTranscriptReplayMachine();
    const projected = updates(
      machine,
      record('notification-1', 'user', {
        subtype: 'notification',
        message: {
          role: 'user',
          parts: [{ text: '<task-notification />' }],
        },
        systemPayload: {
          displayText: 'Background agent completed.',
          backgroundTask: {
            taskId: 'task-1',
            status: 'completed',
            kind: 'agent',
          },
        },
      }),
    );

    expect(projected).toMatchObject([
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'Background agent completed.' },
        _meta: {
          source: 'background_notification',
          qwenDiscreteMessage: true,
          backgroundTask: {
            taskId: 'task-1',
            status: 'completed',
            kind: 'agent',
          },
          qwenTranscript: { sourceRecordIds: ['notification-1'] },
        },
      },
    ]);
  });

  // 【補足】cron（定期実行ジョブ）が投入した記録は、モデル向けテキストではなく displayText と source: 'cron' で再生されることを確認する。
  it('preserves cron display text and source metadata during replay', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      record('cron-1', 'user', {
        subtype: 'cron',
        message: {
          role: 'user',
          parts: [{ text: 'cron model text' }],
        },
        systemPayload: { displayText: 'Cron job fired' },
      }),
    );

    expect(projected).toMatchObject([
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'Cron job fired' },
        _meta: {
          source: 'cron',
          qwenTranscript: { sourceRecordIds: ['cron-1'] },
        },
      },
    ]);
  });

  // 【補足】ユーザー記録の再生では、モデル向けに展開されたプロンプト（@file 展開後の本文や UserPromptSubmit フックが
  // 差し込んだ `<qwen:user-prompt-submit-context>` タグ付きコンテキスト）ではなく、ユーザーが実際に打った displayText を表示し、
  // 画像パートは残すことを確認する。
  it('uses clean user display metadata while preserving image parts', () => {
    const machine = createTranscriptReplayMachine();
    const projected = updates(
      machine,
      record('user-1', 'user', {
        message: {
          role: 'user',
          parts: [
            {
              inlineData: {
                data: 'image-data',
                mimeType: 'image/png',
              },
            },
            { text: 'expanded model prompt' },
            {
              text: [
                '<qwen:user-prompt-submit-context>',
                'hook-only context',
                '</qwen:user-prompt-submit-context>',
              ].join('\n'),
            },
          ],
        },
        systemPayload: {
          displayText: 'raw @file prompt',
          hookContext: 'hook-only context',
        },
      }),
    );

    expect(projected).toMatchObject([
      {
        sessionUpdate: 'user_message_chunk',
        content: {
          type: 'image',
          data: 'image-data',
          mimeType: 'image/png',
        },
      },
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'raw @file prompt' },
      },
    ]);
  });

  // 【補足】入力注釈（inputAnnotations: 入力欄で @ 参照したファイル／MCP リソース／拡張機能などの位置と参照先）が、
  // 保存済みユーザー記録から _meta にそのまま復元されることを、参照種別ごとに確認する。UI は再生後も参照チップを再表示できる。
  it.each([
    ['file', '@README.md'],
    ['mcp', '@mcp:o2'],
    ['extension', '@ext:browser'],
  ])('restores %s input annotations from saved user records', (kind, text) => {
    const inputAnnotations = [
      {
        type: 'reference',
        start: 0,
        end: text.length,
        text,
        reference: { id: text, kind, value: text.slice(1), serialized: text },
      },
    ];
    const projected = updates(
      createTranscriptReplayMachine(),
      record('user-tag', 'user', {
        daemonPromptId: 'tag-prompt',
        message: { role: 'user', parts: [{ text: 'expanded model input' }] },
        systemPayload: { displayText: text, hookContext: '', inputAnnotations },
      }),
    );

    expect(projected).toEqual([
      expect.objectContaining({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text },
        _meta: expect.objectContaining({
          inputAnnotations,
          promptId: 'tag-prompt',
          qwenTranscript: {
            sourceRecordIds: ['user-tag'],
            segmentId: 'user-tag:0',
          },
        }),
      }),
    ]);
  });

  // 【補足】inputAnnotations が欠落・非配列・オブジェクト要素を 1 つも含まない場合は、_meta に inputAnnotations を付けないことを確認する。
  it.each([undefined, null, 'invalid', {}, [null], ['x'], [[null]]])(
    'ignores missing or non-array saved input annotations (%j)',
    (inputAnnotations) => {
      const projected = updates(
        createTranscriptReplayMachine(),
        record('user-plain', 'user', {
          message: { role: 'user', parts: [{ text: '@README.md' }] },
          systemPayload: {
            displayText: '@README.md',
            hookContext: '',
            inputAnnotations,
          },
        }),
      );
      expect(projected[0]._meta).not.toHaveProperty('inputAnnotations');
      expect(projected[0]).toMatchObject({
        content: { type: 'text', text: '@README.md' },
      });
    },
  );

  // 【補足】配列内に null や文字列が混ざっていても、オブジェクト要素だけを転送することを確認する。
  it('forwards only object elements from saved input annotations', () => {
    const valid = {
      type: 'reference',
      start: 0,
      end: 10,
      text: '@README.md',
      reference: {
        id: '@README.md',
        kind: 'file',
        value: 'README.md',
        serialized: '@README.md',
      },
    };
    const projected = updates(
      createTranscriptReplayMachine(),
      record('user-mixed', 'user', {
        message: { role: 'user', parts: [{ text: '@README.md' }] },
        systemPayload: {
          displayText: '@README.md',
          hookContext: '',
          inputAnnotations: [valid, null, 'x'],
        },
      }),
    );
    expect(projected[0]._meta).toMatchObject({ inputAnnotations: [valid] });
  });

  // 【補足】displayText が無い記録でも、最後のパートが「タグだけで構成された完全なフックコンテキスト」なら取り除くことを確認する。
  it('strips only a complete final tag-only context part', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      record('user-1', 'user', {
        message: {
          role: 'user',
          parts: [
            { text: 'user prompt' },
            {
              text: [
                '<qwen:user-prompt-submit-context>',
                'hook-only context',
                '</qwen:user-prompt-submit-context>',
              ].join('\n'),
            },
          ],
        },
      }),
    );

    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      content: { type: 'text', text: 'user prompt' },
    });
  });

  // 【補足】タグで囲まれていない古い形式のフックコンテキストは、ユーザー本文との境界を確実に判定できないため、
  // 誤って本文を消さないよう残したまま再生することを確認する。
  it('preserves legacy bare hook context without a reliable boundary', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      record('user-1', 'user', {
        message: {
          role: 'user',
          parts: [
            { text: 'user prompt' },
            { text: 'legacy bare hook context' },
          ],
        },
      }),
    );

    expect(projected).toMatchObject([
      { content: { type: 'text', text: 'user prompt' } },
      { content: { type: 'text', text: 'legacy bare hook context' } },
    ]);
  });

  // 【補足】Live（リアルタイム音声対話）のモデル応答記録（subtype: 'realtime_message'）は、source: 'realtime_voice' 付きの
  // 独立メッセージとして再生され、発話ごとの区切りが保たれることを確認する。
  it('preserves Live dialogue boundaries and source during replay', () => {
    const machine = createTranscriptReplayMachine();
    const projected = updates(
      machine,
      record('realtime-1', 'assistant', {
        subtype: 'realtime_message',
        message: {
          role: 'model',
          parts: [{ text: 'Realtime answer' }],
        },
      }),
    );

    expect(projected).toMatchObject([
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Realtime answer' },
        _meta: {
          source: 'realtime_voice',
          qwenDiscreteMessage: true,
          qwenTranscript: { sourceRecordIds: ['realtime-1'] },
        },
      },
    ]);
  });

  // 【補足】UserPromptSubmit フック（ユーザー送信時に追加コンテキストを差し込むフック）由来のテキストの「出自（provenance）」を
  // どう判定してユーザー表示から除くか、および添付・リソースリンクの再生をまとめて検証するグループ。
  // tagged は、フックが差し込んだコンテキストを囲むタグ付きテキストの見本。
  describe('UserPromptSubmit hook context provenance', () => {
    const tagged =
      '<qwen:user-prompt-submit-context>\ninjected hook context\n</qwen:user-prompt-submit-context>';

    // 【補足】ユーザーが添付したリソースリンク（resource_link）が URI・メタデータを変えずに再生されること。
    // displayText が空文字なら本文の更新は出さずリンクだけになること、全更新に promptId が付くこと、
    // そして入力オブジェクトとは別インスタンス（コピー）が返ること（not.toBe）を確認する。
    it.each(['read both', ''])(
      'replays original resource links with unchanged URIs and metadata (%j)',
      (text) => {
        const resourceLinks = [
          {
            type: 'resource_link',
            uri: 'transit://resource-a',
            name: 'notes.md',
            mimeType: 'text/markdown',
            size: 0,
            title: 'First notes',
            description: 'Original reference',
            annotations: { audience: ['user'], priority: 0.5 },
            _meta: { preview: { version: 1 } },
          },
          {
            type: 'resource_link',
            uri: 'https://example.com/notes.md',
            name: 'notes.md',
            mimeType: null,
          },
        ];
        const projected = updates(
          createTranscriptReplayMachine(),
          record('user-resource', 'user', {
            daemonPromptId: 'resource-prompt',
            message: {
              role: 'user',
              parts: [{ text: 'expanded model input' }],
            },
            systemPayload: {
              displayText: text,
              hookContext: '',
              resourceLinks,
            },
          }),
        );

        expect(
          projected.map((update) =>
            'content' in update ? update.content : update,
          ),
        ).toEqual([
          ...(text ? [{ type: 'text', text }] : []),
          ...resourceLinks,
        ]);
        for (const update of projected) {
          expect(update._meta).toMatchObject({
            promptId: 'resource-prompt',
            qwenTranscript: { sourceRecordIds: ['user-resource'] },
          });
        }
        const lastUpdate = projected.at(-1)!;
        expect(
          'content' in lastUpdate ? lastUpdate.content : lastUpdate,
        ).not.toBe(resourceLinks[1]);
      },
    );

    // 【補足】不正なリソースリンク（null、name 欠落、空 URI）は無視し、モデル向けの fileData パートからリンクを推測して作らないことを確認する。
    it('ignores invalid resource references and does not infer them from fileData', () => {
      const projected = updates(
        createTranscriptReplayMachine(),
        record('user-resource', 'user', {
          message: {
            role: 'user',
            parts: [
              { text: 'read' },
              { fileData: { fileUri: 'https://example.com/video.mp4' } },
            ],
          },
          systemPayload: {
            displayText: 'read',
            hookContext: '',
            resourceLinks: [
              null,
              { type: 'resource_link', uri: 'transit://x' },
              {
                type: 'resource_link',
                uri: '',
                name: 'empty',
              },
            ],
          },
        }),
      );

      expect(
        projected.map((update) =>
          'content' in update ? update.content : update,
        ),
      ).toEqual([{ type: 'text', text: 'read' }]);
    });

    // 【補足】デーモンにアップロードされた添付（attachmentReferences）は、base64 の本体を埋め込まず attachmentId 参照のまま再生されることを確認する。
    // UI は必要になったときに attachmentId で中身を取得（hydrate）する。
    it('replays daemon attachment references without embedding base64', () => {
      const projected = updates(
        createTranscriptReplayMachine(),
        record('user-media-ref', 'user', {
          message: { role: 'user', parts: [{ text: 'describe this' }] },
          systemPayload: {
            displayText: 'describe this',
            hookContext: '',
            attachmentReferences: [
              {
                type: 'image',
                attachmentId: 'media-1',
                mimeType: 'image/png',
                size: 3,
              },
            ],
          },
        }),
      );

      expect(projected).toMatchObject([
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'describe this' },
        },
        {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'image',
            attachmentId: 'media-1',
            mimeType: 'image/png',
            size: 3,
          },
        },
      ]);
    });

    // 【補足】ファイル添付の場合、本文末尾の生成トークン `@attachment:///…` を取り除いた本文と、
    // resource 型の添付参照（attachmentId 付き）の 2 件が再生されることを確認する。
    it('replays file attachment references for hydration and preview', () => {
      const projected = updates(
        createTranscriptReplayMachine(),
        record('user-file-ref', 'user', {
          message: {
            role: 'user',
            parts: [{ text: 'check\n\n@attachment:///notes.json' }],
          },
          systemPayload: {
            displayText: 'check\n\n@attachment:///notes.json',
            hookContext: '',
            attachmentReferences: [
              {
                type: 'resource',
                attachmentId: 'notes.json',
                mimeType: 'application/json',
                size: 6,
              },
            ],
          },
        }),
      );

      expect(projected).toMatchObject([
        {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'text',
            text: 'check',
          },
        },
        {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'resource',
            attachmentId: 'notes.json',
            mimeType: 'application/json',
            size: 6,
          },
        },
      ]);
    });

    it('replaces text parts with displayText while preserving image parts', () => {
      // displayText must replace all model-facing text while the image part
      // survives (the previous early-return path dropped it).
      // 日本語
      // displayText はモデル向けテキストをすべて置き換え、画像パートは残らなければならない（以前の早期 return の経路では画像が落ちていた）。
      const projected = updates(
        createTranscriptReplayMachine(),
        record('user-1', 'user', {
          message: {
            role: 'user',
            parts: [
              {
                inlineData: {
                  data: 'abc123',
                  mimeType: 'image/png',
                },
              },
              { text: 'my prompt' },
              { text: 'expanded extra' },
              { text: tagged },
            ],
          },
          systemPayload: {
            displayText: 'my prompt',
            hookContext: 'injected hook context',
          },
        }),
      );

      expect(projected).toMatchObject([
        {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'image',
            data: 'abc123',
            mimeType: 'image/png',
          },
        },
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'my prompt' },
        },
      ]);
      expect(projected).toHaveLength(2);
    });

    it('appends displayText after an image-only record', () => {
      // With no text part to replace, displayText is appended after the image.
      // 置き換えるテキストパートが無いので、displayText は画像の後に追加される。
      const projected = updates(
        createTranscriptReplayMachine(),
        record('user-img-only', 'user', {
          message: {
            role: 'user',
            parts: [
              {
                inlineData: {
                  data: 'abc',
                  mimeType: 'image/png',
                },
              },
            ],
          },
          systemPayload: {
            displayText: 'my image prompt',
            hookContext: 'injected hook context',
          },
        }),
      );

      expect(projected).toMatchObject([
        {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'image',
            data: 'abc',
            mimeType: 'image/png',
          },
        },
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'my image prompt' },
        },
      ]);
      expect(projected).toHaveLength(2);
    });

    // 【補足】画像だけの記録で displayText が空文字なら、空のテキスト更新を足さず、診断も出さないことを確認する。
    it('does not append empty displayText after an image-only record', () => {
      const onDiagnostic = vi.fn();
      const projected = updates(
        createTranscriptReplayMachine({ onDiagnostic }),
        record('user-img-only-empty-display', 'user', {
          message: {
            role: 'user',
            parts: [
              {
                inlineData: {
                  data: 'abc',
                  mimeType: 'image/png',
                },
              },
            ],
          },
          systemPayload: {
            displayText: '',
            hookContext: 'injected hook context',
          },
        }),
      );

      expect(projected).toMatchObject([
        {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'image',
            data: 'abc',
            mimeType: 'image/png',
          },
        },
      ]);
      expect(projected).toHaveLength(1);
      expect(onDiagnostic).not.toHaveBeenCalled();
    });

    // 【補足】displayText が無くても、末尾パート全体がタグ付きブロックならフックコンテキストとして取り除くことを確認する。
    it('strips a trailing whole-part tagged block when displayText is absent', () => {
      const projected = updates(
        createTranscriptReplayMachine(),
        record('user-2', 'user', {
          message: {
            role: 'user',
            parts: [{ text: 'my prompt' }, { text: tagged }],
          },
        }),
      );

      expect(projected).toMatchObject([
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'my prompt' },
        },
      ]);
      expect(projected).toHaveLength(1);
    });

    // 【補足】hookContext を持たない（displayText だけの 1 フィールド形式で記録した過去のリリース版の）記録でも、
    // 末尾パートがタグ付きブロックならユーザー入力由来と証明できるので displayText を採用することを確認する。
    it('uses released single-field displayText when the final tag proves provenance', () => {
      const projected = updates(
        createTranscriptReplayMachine(),
        record('user-single-field-display', 'user', {
          message: {
            role: 'user',
            parts: [
              {
                inlineData: {
                  data: 'abc123',
                  mimeType: 'image/png',
                },
              },
              { text: 'model-bound prompt' },
              { text: 'legacy bare hook context' },
              { text: tagged },
            ],
          },
          systemPayload: {
            displayText: 'raw @file prompt',
          },
        }),
      );

      expect(projected).toMatchObject([
        {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'image',
            data: 'abc123',
            mimeType: 'image/png',
          },
        },
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'raw @file prompt' },
        },
      ]);
      expect(projected).toHaveLength(2);
    });

    // 【補足】タグによる裏付けも hookContext も無い通常のユーザー記録では、displayText（通知風のラベルかもしれない）を信用せず、
    // 元のパートをそのまま再生することを確認する。
    it('does not trust bare displayText on plain user records', () => {
      const projected = updates(
        createTranscriptReplayMachine(),
        record('user-bare-display', 'user', {
          message: {
            role: 'user',
            parts: [
              {
                inlineData: {
                  data: 'abc123',
                  mimeType: 'image/png',
                },
              },
              { text: 'model-bound prompt' },
              { text: 'legacy bare hook context' },
            ],
          },
          systemPayload: {
            displayText: 'notification-style label',
          },
        }),
      );

      expect(projected).toMatchObject([
        {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'image',
            data: 'abc123',
            mimeType: 'image/png',
          },
        },
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'model-bound prompt' },
        },
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'legacy bare hook context' },
        },
      ]);
      expect(projected).toHaveLength(3);
    });

    // 【補足】hookContext と対になった displayText は空文字でも正式な値とみなし、テキストは出さず画像だけを再生することを確認する。
    it('treats paired empty displayText as authoritative', () => {
      const projected = updates(
        createTranscriptReplayMachine(),
        record('user-empty-display', 'user', {
          message: {
            role: 'user',
            parts: [
              { text: 'expanded model prompt' },
              {
                inlineData: {
                  data: 'abc123',
                  mimeType: 'image/png',
                },
              },
              { text: tagged },
            ],
          },
          systemPayload: {
            displayText: '',
            hookContext: 'injected hook context',
          },
        }),
      );

      expect(projected).toMatchObject([
        {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'image',
            data: 'abc123',
            mimeType: 'image/png',
          },
        },
      ]);
      expect(projected).toHaveLength(1);
    });

    // 【補足】パートがタグ形式の 1 つだけなら、それはユーザー自身が打った本文かもしれないので削除せずに残すことを確認する。
    it('keeps a sole part that matches the tag shape', () => {
      const projected = updates(
        createTranscriptReplayMachine(),
        record('user-3', 'user', {
          message: {
            role: 'user',
            parts: [{ text: tagged }],
          },
        }),
      );

      expect(projected).toMatchObject([
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: tagged },
        },
      ]);
    });
  });

  // 【補足】ツール実行中に割り込んで送られたユーザーメッセージ（subtype: 'mid_turn_user_message'）も、
  // テキストと添付参照の両方を source: 'mid_turn_message_injected' 付きの独立メッセージとして再生することを確認する。
  it('replays attachment references from a mid-turn user record', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      record('mid-turn-media', 'user', {
        subtype: 'mid_turn_user_message',
        message: { role: 'user', parts: [{ text: 'inspect image' }] },
        systemPayload: {
          displayText: 'inspect image',
          attachmentReferences: [
            {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        },
      }),
    );

    expect(projected).toMatchObject([
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'inspect image' },
        _meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      },
      {
        sessionUpdate: 'user_message_chunk',
        content: {
          type: 'image',
          attachmentId: 'media-1',
          mimeType: 'image/png',
          size: 3,
        },
        _meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      },
    ]);
  });

  // 【補足】画像だけの割り込みメッセージでは、モデル向けに付けた定型の接頭辞
  // （'[User message received during tool execution]: '）を表示せず、画像参照だけを再生することを確認する。
  it('replays an image-only mid-turn record without its synthetic prefix', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      record('mid-turn-image-only', 'user', {
        subtype: 'mid_turn_user_message',
        message: {
          role: 'user',
          parts: [{ text: '[User message received during tool execution]: ' }],
        },
        systemPayload: {
          displayText: '',
          attachmentReferences: [
            {
              type: 'image',
              attachmentId: 'media-only',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        },
      }),
    );

    expect(projected).toMatchObject([
      {
        sessionUpdate: 'user_message_chunk',
        content: {
          type: 'image',
          attachmentId: 'media-only',
          mimeType: 'image/png',
          size: 3,
        },
        _meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      },
    ]);
  });

  // 【補足】添付参照が無い（古い形式の）割り込みメッセージでは、インラインの画像データ（inlineData）にフォールバックして再生することを確認する。
  it('falls back to inline parts for an image-only mid-turn record without references', () => {
    const projected = updates(
      createTranscriptReplayMachine(),
      record('mid-turn-inline-image-only', 'user', {
        subtype: 'mid_turn_user_message',
        message: {
          role: 'user',
          parts: [{ inlineData: { data: 'AQID', mimeType: 'image/png' } }],
        },
        systemPayload: { displayText: '' },
      }),
    );

    expect(projected).toMatchObject([
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'image', data: 'AQID', mimeType: 'image/png' },
        _meta: {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        },
      },
    ]);
  });

  // 【補足】assistant 記録のパート順が保たれ、思考パートは agent_thought_chunk、通常テキストは agent_message_chunk になること、
  // および _meta に記録時刻（エポックミリ秒）と元記録 id が載ることを確認する。
  it('projects ordered message parts with source metadata', () => {
    const machine = createTranscriptReplayMachine();
    const projected = updates(
      machine,
      record('assistant-1', 'assistant', {
        message: {
          role: 'model',
          parts: [{ text: 'thinking', thought: true }, { text: 'answer' }],
        },
      }),
    );

    expect(projected.map((update) => update.sessionUpdate)).toEqual([
      'agent_thought_chunk',
      'agent_message_chunk',
    ]);
    expect(projected[0]?._meta).toMatchObject({
      timestamp: Date.parse('2026-07-14T00:00:00.000Z'),
      qwenTranscript: { sourceRecordIds: ['assistant-1'] },
    });
  });

  // 【補足】id を持たない functionCall には決定的な合成 id（qwen-replay-tool:<記録id>:<パート番号>）が付くこと。
  // 結果が来ないまま finalize() すると、MISSING_TRANSCRIPT_TOOL_RESULT_MESSAGE 付きの failed 更新で閉じ、
  // missing_tool_result 診断を出すこと。2 回目の finalize() は何も出さない（二重に閉じない）ことを確認する。
  it('uses stable synthetic ids and finalizes dangling calls once', () => {
    const onDiagnostic = vi.fn();
    const machine = createTranscriptReplayMachine({ onDiagnostic });
    const projected = updates(
      machine,
      record('assistant-1', 'assistant', {
        message: {
          role: 'model',
          parts: [{ functionCall: { name: 'read_file', args: {} } }],
        },
      }),
    );

    expect(projected[0]).toMatchObject({
      sessionUpdate: 'tool_call',
      toolCallId: 'qwen-replay-tool:assistant-1:0',
    });
    const finalized = [...machine.finalize()].map((item) => item.update);
    expect(finalized[0]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'qwen-replay-tool:assistant-1:0',
      status: 'failed',
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: MISSING_TRANSCRIPT_TOOL_RESULT_MESSAGE,
          },
        },
      ],
    });
    expect(onDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'missing_tool_result',
        affectsCompleteness: true,
        recordId: 'assistant-1',
      }),
    );
    expect([...machine.finalize()]).toEqual([]);
  });

  // 【補足】skipFinalizeCallIds に含まれる呼び出し（ユーザーの回答待ちの ask_user_question など）は finalize() で
  // 「結果欠落」として閉じず、保留（pendingToolCalls）のまま残すことを確認する。それ以外（run_shell_command）は failed で閉じる。
  // 回答待ちの質問をページ再生のたびに失敗扱いにしないため。
  it('skips finalize for selected ask_user_question call ids', () => {
    const machine = createTranscriptReplayMachine({
      skipFinalizeCallIds: new Set(['call-auq']),
    });
    updates(
      machine,
      record('assistant-1', 'assistant', {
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
            {
              functionCall: {
                id: 'call-bash',
                name: 'run_shell_command',
                args: { command: 'ls' },
              },
            },
          ],
        },
      }),
    );

    const finalized = [...machine.finalize()].map((item) => item.update);
    expect(finalized).toHaveLength(1);
    expect(finalized[0]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-bash',
      status: 'failed',
    });
    expect(machine.snapshot().pendingToolCalls).toEqual([
      expect.objectContaining({ callId: 'call-auq' }),
    ]);
  });

  // 【補足】重複排除による改名後も、スキップ集合は元の（raw）id で照合されることを確認する（PendingTranscriptToolCall.rawCallId を使う）。
  it('matches the skip set against raw transcript ids after dedup renames', () => {
    const machine = createTranscriptReplayMachine({
      skipFinalizeCallIds: new Set(['call-auq']),
    });
    // Two dangling calls with the SAME transcript id: the second is renamed
    // to `call-auq:2`, but the skip set (derived from chat history) holds
    // the raw id, so both must stay pending.
    // 日本語
    // 同じトランスクリプト id を持つ未完了の呼び出しが 2 つある: 2 つ目は `call-auq:2` に改名されるが、
    // （チャット履歴から作られる）スキップ集合は生の id を持つので、両方とも保留のまま残らなければならない。
    updates(
      machine,
      record('assistant-1', 'assistant', {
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
      }),
    );
    updates(
      machine,
      record('assistant-2', 'assistant', {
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
      }),
    );

    expect([...machine.finalize()]).toEqual([]);
    expect(machine.snapshot().pendingToolCalls).toHaveLength(2);
  });

  // 【補足】構造化されたシェル結果（type: 'shell_result'）が、完了・失敗・キャンセル・タイムアウトのいずれでも
  // 平坦化されずに rawOutput としてそのまま再生されること、モデル向けの旧形式の応答（Legacy model-facing envelope）には
  // 置き換わらないこと、状態が success なら completed／それ以外なら failed になることを確認する。
  // `as const` はリテラル型（'shell_result' や 1）に固定する指定で、Java の定数とは違い型そのものを狭める。
  it.each(['completed', 'failed', 'cancelled', 'timed_out'] as const)(
    'replays persisted structured shell %s results without flattening metadata',
    (outcome) => {
      const resultDisplay = {
        type: 'shell_result' as const,
        version: 1 as const,
        text: 'Display text differs from model envelope',
        output: outcome === 'completed' ? '' : 'partial 😀 output',
        directory: '/workspace/项目',
        exitCode: outcome === 'completed' ? 0 : null,
        signal: outcome === 'cancelled' ? 15 : null,
        pid: 42,
        error: outcome === 'failed' ? 'execution failed' : null,
        outcome,
        notices: ['Output persisted', 'Retained notice'],
        truncated: true,
        outputFiles: ['/tmp/shell-output.log'],
      };
      const projected = updates(
        createTranscriptReplayMachine(),
        record('shell-result', 'tool_result', {
          toolCallResult: {
            callId: 'shell-1',
            toolName: 'run_shell_command',
            status: outcome === 'completed' ? 'success' : 'error',
            resultDisplay,
          },
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'shell-1',
                  name: 'run_shell_command',
                  response: { output: 'Legacy model-facing envelope' },
                },
              },
            ],
          },
        }),
      );
      expect(projected).toHaveLength(1);
      expect(projected[0]).toMatchObject({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'shell-1',
        status: outcome === 'completed' ? 'completed' : 'failed',
        rawOutput: resultDisplay,
      });
      expect(projected[0]).toHaveProperty('rawOutput', resultDisplay);
    },
  );

  // 【補足】Agent ツール（サブエージェント起動）の結果（resultDisplay.type: 'task_execution'）から、
  // サブエージェントの識別情報（agentName: '/root/<名前>'、depth: 1、kind: 'subagent'）を再構築して _meta.agent に付けることを確認する。
  // UI はこれでサブエージェントのカードを親の会話に入れ子表示する。
  it('rebuilds agent identity on a replayed Agent result', () => {
    const machine = createTranscriptReplayMachine();
    const result = updates(
      machine,
      record('agent-result', 'tool_result', {
        toolCallResult: {
          callId: 'agent-1',
          status: 'success',
          resultDisplay: {
            type: 'task_execution',
            subagentName: 'general-purpose',
            status: 'completed',
            result: 'done',
          },
        },
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'agent-1',
                name: 'agent',
                response: { output: 'done' },
              },
            },
          ],
        },
      }),
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'agent-1',
      _meta: {
        agent: {
          agentName: '/root/general-purpose',
          depth: 1,
          kind: 'subagent',
        },
      },
    });
  });

  // 【補足】サブエージェント名が無い結果には識別情報を付けない（推測で作らない）ことを確認する。
  it('leaves a task_execution result without a subagent name unattributed', () => {
    const machine = createTranscriptReplayMachine();
    const result = updates(
      machine,
      record('agent-result', 'tool_result', {
        toolCallResult: {
          callId: 'agent-1',
          status: 'success',
          resultDisplay: {
            type: 'task_execution',
            status: 'completed',
            result: 'done',
          },
        },
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'agent-1',
                name: 'agent',
                response: { output: 'done' },
              },
            },
          ],
        },
      }),
    );
    expect(result).toHaveLength(1);
    expect(
      (result[0] as { _meta?: Record<string, unknown> })._meta?.['agent'],
    ).toBeUndefined();
  });

  it('leaves a blocked spawn unattributed instead of minting from the raw request', () => {
    // Every Agent-tool rejection returns through `buildSpawnBlockedResult`,
    // which echoes the model-supplied `subagent_type` verbatim with
    // `status: 'failed'`. That string never reached `SubagentValidator` and
    // nothing ran, so replay must not stamp an identity path on it. The name
    // is deliberately a single valid segment: only the status guard can
    // reject this fixture, so the name guard cannot mask it.
    // 日本語
    // Agent ツールの拒否はすべて `buildSpawnBlockedResult` を経由して返り、モデルが指定した `subagent_type` を
    // そのまま `status: 'failed'` 付きで返す。その文字列は `SubagentValidator` に届いておらず何も実行されていないので、
    // 再生でそれに識別パスを付けてはならない。名前はあえて 1 つの有効なセグメントにしている: このフィクスチャを
    // 拒否できるのはステータスのガードだけなので、名前のガードが結果を覆い隠すことはない。
    const machine = createTranscriptReplayMachine();
    const result = updates(
      machine,
      record('agent-result', 'tool_result', {
        toolCallResult: {
          callId: 'agent-1',
          status: 'error',
          resultDisplay: {
            type: 'task_execution',
            subagentName: 'reviewer',
            status: 'failed',
            terminateReason: 'Nesting depth limit reached (max 5)',
          },
        },
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'agent-1',
                name: 'agent',
                response: { output: 'blocked' },
              },
            },
          ],
        },
      }),
    );
    expect(result).toHaveLength(1);
    expect(
      (result[0] as { _meta?: Record<string, unknown> })._meta?.['agent'],
    ).toBeUndefined();
  });

  // 【補足】executionMode（foreground/background）を持っていても、ワークツリー準備失敗やモデルスロット待ちでのキャンセルなど
  // 実際には実行されなかったケースでは識別情報を付けないことを確認する。
  it.each([
    [
      'worktree provisioning failed',
      {
        status: 'failed',
        executionMode: 'foreground',
        terminateReason: 'worktree provisioning failed',
      },
    ],
    [
      'foreground model-slot cancel',
      { status: 'cancelled', executionMode: 'foreground' },
    ],
  ])(
    'leaves a %s display unattributed although it carries an execution mode',
    (_label, extra) => {
      // Both rejection paths persist `executionMode` for a subagent whose
      // session never registered, so the mode alone is not evidence that
      // anything ran; the live wire stamps nothing on these frames either.
      // 日本語
      // どちらの拒否経路も、セッションが登録されなかったサブエージェントについて `executionMode` を永続化するので、
      // モードだけでは何かが実行された証拠にならない。ライブの通信でもこれらのフレームには何も付けない。
      const machine = createTranscriptReplayMachine();
      const result = updates(
        machine,
        record('agent-result', 'tool_result', {
          toolCallResult: {
            callId: 'agent-1',
            status: 'error',
            resultDisplay: {
              type: 'task_execution',
              subagentName: 'researcher',
              subagentSessionReady: false,
              ...extra,
            },
          },
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'agent-1',
                  name: 'agent',
                  response: { output: 'failed' },
                },
              },
            ],
          },
        }),
      );
      expect(
        (result[0] as { _meta?: Record<string, unknown> })._meta?.['agent'],
      ).toBeUndefined();
    },
  );

  // 【補足】status が欠落・非文字列・null の表示には識別情報を付けないことを確認する（許可リストの status だけを証拠とする）。
  it.each([
    ['absent', undefined],
    ['non-string', 42],
    ['null', null],
  ])('leaves a display with %s status unattributed', (_label, status) => {
    // A truncated record or an older writer can omit the status entirely.
    // Only an allowlisted status is evidence that a subagent ran.
    // 日本語
    // 切り詰められた記録や古いバージョンの書き込みでは status 自体が無いことがある。
    // 許可リストにある status だけが、サブエージェントが実行された証拠になる。
    const machine = createTranscriptReplayMachine();
    const display: Record<string, unknown> = {
      type: 'task_execution',
      subagentName: 'reviewer',
    };
    if (status !== undefined) display['status'] = status;
    const result = updates(
      machine,
      record('agent-result', 'tool_result', {
        toolCallResult: {
          callId: 'agent-1',
          status: 'success',
          resultDisplay: display,
        },
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'agent-1',
                name: 'agent',
                response: { output: 'done' },
              },
            },
          ],
        },
      }),
    );
    expect(
      (result[0] as { _meta?: Record<string, unknown> })._meta?.['agent'],
    ).toBeUndefined();
  });

  // 【補足】background（起動後に切り離された）や cancelled（実行中に取り消された）は実際に動いたサブエージェントなので、
  // 識別情報を付けることを確認する（拒否しすぎて本物のサブエージェントを無名にしないため）。
  it('attributes a background or cancelled subagent that really ran', () => {
    // `background` (AgentTool detaches after spawn) and `cancelled` are
    // resolved statuses whose display carries the validated
    // `subagentConfig.name`, not the raw request string, so rejecting them
    // would unattribute a subagent that genuinely ran. The name is a single
    // valid segment: only the status guard can reject this fixture.
    // 日本語
    // `background`（AgentTool が起動後に切り離す）と `cancelled` は確定したステータスで、その表示には生のリクエスト文字列ではなく
    // 検証済みの `subagentConfig.name` が入っている。だからそれらを拒否すると、実際に動いたサブエージェントの帰属を
    // 失わせてしまう。名前は 1 つの有効なセグメント: このフィクスチャを拒否できるのはステータスのガードだけ。
    for (const status of ['background', 'cancelled'] as const) {
      const machine = createTranscriptReplayMachine();
      const result = updates(
        machine,
        record('agent-result', 'tool_result', {
          toolCallResult: {
            callId: 'agent-1',
            status: 'success',
            resultDisplay: {
              type: 'task_execution',
              subagentName: 'researcher',
              status,
            },
          },
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'agent-1',
                  name: 'agent',
                  response: { output: 'done' },
                },
              },
            ],
          },
        }),
      );
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'agent-1',
        _meta: {
          agent: {
            agentName: '/root/researcher',
            depth: 1,
            kind: 'subagent',
          },
        },
      });
    }
  });

  // 【補足】起動後に例外で失敗したサブエージェント（subagentSessionReady: true で実行開始済み）には識別情報を付けることを確認する。
  it('attributes a subagent that ran and then failed', () => {
    // A run that throws returns `{ ...currentDisplay, status: 'failed' }`, so
    // the frame keeps the validated name *and* its `executionMode`. Single
    // valid segment: only the started/status guard can reject this fixture.
    // 日本語
    // 例外を投げた実行は `{ ...currentDisplay, status: 'failed' }` を返すので、フレームは検証済みの名前と `executionMode` の
    // 両方を保持する。1 つの有効なセグメント: このフィクスチャを拒否できるのは開始済み／ステータスのガードだけ。
    for (const executionMode of ['foreground', 'background'] as const) {
      const machine = createTranscriptReplayMachine();
      const result = updates(
        machine,
        record('agent-result', 'tool_result', {
          toolCallResult: {
            callId: 'agent-1',
            status: 'error',
            resultDisplay: {
              type: 'task_execution',
              subagentName: 'researcher',
              status: 'failed',
              executionMode,
              subagentSessionReady: true,
              terminateReason: 'Failed to run subagent: boom',
            },
          },
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'agent-1',
                  name: 'agent',
                  response: { output: 'boom' },
                },
              },
            ],
          },
        }),
      );
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'agent-1',
        _meta: {
          agent: {
            agentName: '/root/researcher',
            depth: 1,
            kind: 'subagent',
          },
        },
      });
    }
  });

  // 【補足】永続化されたサブエージェント名が `/` を含む（1 セグメントでない）場合は識別情報を付けないことを確認する。
  it('leaves a spawn unattributed when the persisted name is not one segment', () => {
    // A replayed transcript is read back from disk, so the persisted name is
    // only as trustworthy as whichever version wrote it. Admitting a `/` here
    // would mint `/root/security/deps` — byte-identical to the path a
    // genuinely nested agent gets — collapsing two unrelated cards onto one
    // identity.
    // 日本語
    // 再生されるトランスクリプトはディスクから読み戻すので、永続化された名前の信頼性は、それを書いたバージョン次第である。
    // ここで `/` を許すと `/root/security/deps` が作られ、本当に入れ子になったエージェントのパスとバイト単位で同一になり、
    // 無関係な 2 つのカードが 1 つの識別子に潰れてしまう。
    const machine = createTranscriptReplayMachine();
    const result = updates(
      machine,
      record('agent-result', 'tool_result', {
        toolCallResult: {
          callId: 'agent-1',
          status: 'success',
          resultDisplay: {
            type: 'task_execution',
            subagentName: 'security/deps',
            status: 'completed',
            result: 'done',
          },
        },
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'agent-1',
                name: 'agent',
                response: { output: 'done' },
              },
            },
          ],
        },
      }),
    );
    expect(result).toHaveLength(1);
    expect(
      (result[0] as { _meta?: Record<string, unknown> })._meta?.['agent'],
    ).toBeUndefined();
  });

  // 【補足】Agent 結果の executionSummary（サブエージェントのトークン使用量）が、親ツール呼び出し（parentToolCallId）に
  // 帰属する usage 付きの agent_message_chunk として追加で再生され、累積使用量（cumulativeUsage）にも加算されること。
  // また summarizeReplay()（replay-summary.ts。再接続時に送る要約版の再生）では使用量の更新が省かれ、
  // ツール結果の rawOutput（result と executionSummary を含む）は残ることを確認する（toMatchObject の `{}` は「何らかのオブジェクト」に一致する）。
  it('attributes persisted Agent usage to its parent and omits it in summary', () => {
    const machine = createTranscriptReplayMachine();
    const result = updates(
      machine,
      record('agent-result', 'tool_result', {
        toolCallResult: {
          callId: 'agent-1',
          toolName: 'agent',
          status: 'success',
          resultDisplay: {
            type: 'task_execution',
            result: 'done',
            executionSummary: {
              inputTokens: 100,
              outputTokens: 20,
              totalTokens: 120,
            },
          },
        },
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'agent-1',
                name: 'agent',
                response: { output: 'done' },
              },
            },
          ],
        },
      }),
    );
    expect(result).toHaveLength(2);
    expect(result[1]).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      _meta: {
        parentToolCallId: 'agent-1',
        usage: { inputTokens: 100, outputTokens: 20 },
      },
    });
    const events = result.map((data, id) => ({
      id: id + 1,
      v: 1 as const,
      type: 'session_update',
      data,
    }));
    expect(summarizeReplay(events)).toHaveLength(1);
    expect(summarizeReplay(events)[0]?.data).toMatchObject({
      sessionUpdate: 'tool_call_update',
      rawOutput: { result: 'done', executionSummary: {} },
    });
    expect(machine.snapshot().cumulativeUsage.promptTokens).toBe(100);
  });

  // 【補足】Code Mode（モデルがコードを書き、その中から内部的にツールを呼ぶ実行形態）では、内部のツール結果
  // （subtype: 'code_mode_tool_result'）は UI に出さず、事前に呼び出しが告知された外側の結果（exec や直接呼んだ get_goal）だけを
  // 再生することを確認する。最後に保留が空で finalize() も何も出さない（取りこぼしも誤った欠落扱いもない）ことを確認する。
  it('replays only announced outer results alongside internal Code Mode evidence', () => {
    const machine = createTranscriptReplayMachine();
    updates(
      machine,
      record('calls', 'assistant', {
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'outer', name: 'exec', args: {} } },
            { functionCall: { id: 'direct-goal', name: 'get_goal', args: {} } },
          ],
        },
      }),
    );
    for (const [id, name, provenance] of [
      ['nested-read', 'read_file', 'tool_result'],
      ['nested-goal', 'get_goal', 'goal_runtime'],
    ]) {
      const item = {
        ...record(id, 'tool_result', {
          subtype: 'code_mode_tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id,
                  name,
                  response: { output: 'internal' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: id,
            resultDisplay: 'internal',
            status: 'success',
          },
        }),
        provenance,
      };
      expect(updates(machine, item)).toEqual([]);
    }
    for (const [id, name, provenance] of [
      ['outer', 'exec', 'execution_output'],
      ['direct-goal', 'get_goal', 'goal_runtime'],
    ]) {
      const item = {
        ...record(id, 'tool_result', {
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: { id, name, response: { output: 'visible' } },
              },
            ],
          },
          toolCallResult: {
            callId: id,
            resultDisplay: 'visible',
            status: 'success',
          },
        }),
        provenance,
      };
      expect(updates(machine, item)).toMatchObject([
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: 'completed',
        },
      ]);
    }
    expect(machine.snapshot().pendingToolCalls).toEqual([]);
    expect([...machine.finalize()]).toEqual([]);
  });

  // 【補足】id を持たないツール結果は、同じツール名の保留呼び出しがちょうど 1 つならそれに対応付けることを確認する。
  it('correlates an id-less result only to one same-name pending call', () => {
    const machine = createTranscriptReplayMachine();
    updates(
      machine,
      record('assistant-1', 'assistant', {
        message: {
          role: 'model',
          parts: [
            { functionCall: { name: 'read_file', args: {}, id: 'call-1' } },
          ],
        },
      }),
    );
    const result = updates(
      machine,
      record('result-1', 'tool_result', {
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                response: { output: 'contents' },
              },
            },
          ],
        },
      }),
    );

    expect(result[0]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
    });
    expect(machine.snapshot().pendingToolCalls).toEqual([]);
  });

  // 【補足】編集ツールの差分（diff）を再生するとき、ファイル名（fileName）ではなくフルパス（filePath）を path に使うことを確認する。
  // 同名ファイルが別ディレクトリにある場合に UI が正しいファイルを指せるようにするため。
  it('prefers filePath over the fileName basename when replaying an edit diff', () => {
    const machine = createTranscriptReplayMachine();
    updates(
      machine,
      record('assistant-1', 'assistant', {
        message: {
          role: 'model',
          parts: [
            { functionCall: { name: 'edit_file', args: {}, id: 'call-1' } },
          ],
        },
      }),
    );
    const result = updates(
      machine,
      record('result-1', 'tool_result', {
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'edit_file',
                response: { output: 'edited' },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'call-1',
          resultDisplay: {
            fileDiff: '--- a\n+++ b\n',
            fileName: 'Foo.kt',
            filePath: '/workspace/app/src/main/java/com/example/Foo.kt',
            originalContent: 'old',
            newContent: 'new',
          },
        },
      }),
    );

    expect(result[0]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      content: [
        {
          type: 'diff',
          path: '/workspace/app/src/main/java/com/example/Foo.kt',
          oldText: 'old',
          newText: 'new',
        },
      ],
    });
  });

  // 【補足】filePath が無い古いセッション記録では fileName にフォールバックすることを確認する。
  it('falls back to the fileName basename when filePath is absent (pre-fix persisted sessions)', () => {
    const machine = createTranscriptReplayMachine();
    updates(
      machine,
      record('assistant-1', 'assistant', {
        message: {
          role: 'model',
          parts: [
            { functionCall: { name: 'edit_file', args: {}, id: 'call-1' } },
          ],
        },
      }),
    );
    const result = updates(
      machine,
      record('result-1', 'tool_result', {
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'edit_file',
                response: { output: 'edited' },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'call-1',
          resultDisplay: {
            fileDiff: '--- a\n+++ b\n',
            fileName: 'Foo.kt',
            originalContent: 'old',
            newContent: 'new',
          },
        },
      }),
    );

    expect(result[0]).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      content: [
        {
          type: 'diff',
          path: 'Foo.kt',
          oldText: 'old',
          newText: 'new',
        },
      ],
    });
  });

  // 【補足】id 無しの結果に対して同名の保留呼び出しが 2 つ以上あると対応付けが曖昧なので、どちらにも付けず
  // 合成 id（qwen-replay-tool:<記録id>:result）で単独の更新を作り、ambiguous_tool_call_correlation 診断を出すことを確認する。
  it('reports ambiguous same-name result correlation', () => {
    const onDiagnostic = vi.fn();
    const machine = createTranscriptReplayMachine({ onDiagnostic });
    updates(
      machine,
      record('assistant-1', 'assistant', {
        message: {
          role: 'model',
          parts: [
            { functionCall: { name: 'read_file', args: {}, id: 'call-1' } },
            { functionCall: { name: 'read_file', args: {}, id: 'call-2' } },
          ],
        },
      }),
    );
    const result = updates(
      machine,
      record('result-1', 'tool_result', {
        message: {
          role: 'user',
          parts: [{ functionResponse: { name: 'read_file', response: {} } }],
        },
      }),
    );

    expect(result[0]).toMatchObject({
      toolCallId: 'qwen-replay-tool:result-1:result',
    });
    expect(onDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'ambiguous_tool_call_correlation',
        affectsCompleteness: true,
      }),
    );
  });

  // 【補足】snapshot() の状態を次のマシンに initialState として渡すと同じ状態が復元されること、
  // 未知のバージョン（v: 2）の状態は例外で拒否することを確認する。
  // `as unknown as T` は型を強制的に変換する二段キャスト（テストで意図的に不正値を渡すため）。
  it('carries versioned state across pages and rejects unknown versions', () => {
    const first = createTranscriptReplayMachine();
    updates(
      first,
      record('assistant-1', 'assistant', {
        message: {
          role: 'model',
          parts: [
            { functionCall: { name: 'read_file', args: {}, id: 'call-1' } },
          ],
        },
      }),
    );

    const second = createTranscriptReplayMachine({
      initialState: first.snapshot(),
    });
    expect(second.snapshot()).toEqual(first.snapshot());
    expect(() =>
      createTranscriptReplayMachine({
        initialState: { v: 2 } as unknown as TranscriptReplayStateV1,
      }),
    ).toThrow('Unsupported transcript replay state version');
  });

  // 【補足】引き継ぎ状態の goalState が不正なら、例外にせず捨てて invalid_replay_state 診断を出すことを確認する。
  it('drops a malformed goalState from initialState and reports it', () => {
    const onDiagnostic = vi.fn();
    const machine = createTranscriptReplayMachine({
      onDiagnostic,
      initialState: {
        v: 1,
        pendingToolCalls: [],
        cumulativeUsage: {
          promptTokens: 0,
          cachedTokens: 0,
          candidateTokens: 0,
          apiTimeMs: 0,
        },
        goalState: { v: 2, activity: 'bogus', goal: null },
      } as unknown as TranscriptReplayStateV1,
    });

    expect(onDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'invalid_replay_state',
        message: 'Dropped a malformed Goal state from replay state.',
        affectsCompleteness: true,
      }),
    );
    expect(machine.snapshot().goalState).toBeUndefined();
  });

  // 【補足】引き継ぎ状態の goalCause が不正な場合も同様に捨てて診断を出すことを確認する。
  it('drops a malformed goalCause from initialState and reports it', () => {
    const onDiagnostic = vi.fn();
    const machine = createTranscriptReplayMachine({
      onDiagnostic,
      initialState: {
        v: 1,
        pendingToolCalls: [],
        cumulativeUsage: {
          promptTokens: 0,
          cachedTokens: 0,
          candidateTokens: 0,
          apiTimeMs: 0,
        },
        goalCause: 'bogus',
      } as unknown as TranscriptReplayStateV1,
    });

    expect(onDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'invalid_replay_state',
        message: 'Dropped a malformed Goal cause from replay state.',
        affectsCompleteness: true,
      }),
    );
    expect(machine.snapshot().goalCause).toBeUndefined();
  });

  // 【補足】次の 3 点を決定的（毎回同じ結果）に出力することをまとめて確認する:
  // 1. 履歴の欠落区間（gaps: 親記録が見つからない子記録）の直前に source: 'history_gap' の注記メッセージを挿入する
  //    （欠落注記と本文はセグメント id が別になる）
  // 2. assistant 記録の usageMetadata を累積使用量に加算し、使用量フレームを出す
  // 3. todo_write ツールの結果（type: 'todo_list'）を ACP の plan 更新に変換し、TODO の id・依存（blockedBy）・
  //    計画 id・累積統計（stats）・元のツール呼び出し id を _meta に載せる
  it('emits gaps, todo plans, and cumulative usage deterministically', () => {
    const machine = createTranscriptReplayMachine({
      gaps: [{ childUuid: 'assistant-1', missingParentUuid: 'missing' }],
    });
    const assistant = updates(
      machine,
      record('assistant-1', 'assistant', {
        message: { role: 'model', parts: [{ text: 'answer' }] },
        usageMetadata: {
          promptTokenCount: 5,
          candidatesTokenCount: 3,
        },
      }),
    );
    expect(assistant.map((update) => update.sessionUpdate)).toEqual([
      'agent_message_chunk',
      'agent_message_chunk',
      'agent_message_chunk',
    ]);
    expect(assistant[0]?._meta?.['source']).toBe('history_gap');
    expect(assistant[1]?._meta?.['source']).toBeUndefined();
    expect(
      assistant
        .slice(0, 2)
        .map(
          (update) =>
            (
              update._meta as
                | { qwenTranscript?: { segmentId?: string } }
                | undefined
            )?.qwenTranscript?.segmentId,
        ),
    ).toEqual(['assistant-1:0', 'assistant-1:1']);

    const plan = updates(
      machine,
      record('todo-result', 'tool_result', {
        message: {
          role: 'user',
          parts: [{ functionResponse: { name: 'todo_write', response: {} } }],
        },
        toolCallResult: {
          callId: 'todo-call',
          resultDisplay: {
            type: 'todo_list',
            planId: 'plan-1',
            sessionWorkflow: true,
            todos: [
              {
                id: 'ship',
                content: 'Ship it',
                status: 'completed',
                blockedBy: ['test'],
              },
            ],
          },
        },
      }),
    );
    expect(plan[0]).toMatchObject({
      sessionUpdate: 'plan',
      entries: [
        {
          content: 'Ship it',
          priority: 'medium',
          status: 'completed',
          _meta: {
            qwenTodo: { id: 'ship', blockedBy: ['test'] },
          },
        },
      ],
      _meta: {
        qwenSessionWorkflow: true,
        stats: {
          promptTokens: 5,
          candidateTokens: 3,
          cachedTokens: 0,
          apiTimeMs: 0,
        },
        qwenTodoPlan: { id: 'plan-1' },
        qwenTranscript: {
          planToolCallId: 'todo-call',
          sourceRecordIds: ['todo-result'],
        },
      },
    });
  });
});

// 【補足】ui_telemetry 記録（会話ログに保存された API 応答・ツール呼び出しのテレメトリイベント）から
// 「タイミングフレーム」（_meta.timing を持つ空テキストの agent_message_chunk）を作る機能を検証するグループ。
// UI のタイムライン（リクエスト時間、TTFT = 最初のトークンまでの時間、ツール実行時間）表示に使う。
// includeTiming: true のときだけ有効で、既定のオフでは会話の変換結果にも状態にも一切影響しないことが重要。
// API_RESPONSE_EVENT / TOOL_CALL_EVENT は実データに近い形のイベント見本で、response_text や function_args のような
// 大きなフィールドはフレームに載せてはならない（会話側に既にあるため）。
describe('ui_telemetry timing frames', () => {
  const API_RESPONSE_EVENT = {
    'event.name': EVENT_API_RESPONSE,
    'event.timestamp': '2026-07-14T00:00:06.544Z',
    response_id: 'chatcmpl-abc',
    model: 'qwen3.8-max',
    status_code: 200,
    duration_ms: 6544,
    ttft_ms: 2344,
    input_token_count: 21309,
    output_token_count: 252,
    total_token_count: 21561,
    prompt_id: 'session-1########0',
    auth_type: 'openai',
    response_text: 'a long response body that must not ride along',
  };

  const TOOL_CALL_EVENT = {
    'event.name': EVENT_TOOL_CALL,
    'event.timestamp': '2026-07-14T00:00:06.560Z',
    call_id: 'call_glob_1',
    function_name: 'glob',
    function_args: { pattern: 'must not ride along' },
    duration_ms: 16,
    status: 'success',
    execution_status: 'success',
    success: true,
    prompt_id: 'session-1########0',
    response_id: 'chatcmpl-abc',
    tool_type: 'native',
  };

  // 【補足】uiEvent を包んだ ui_telemetry の system 記録を作るヘルパー。
  function telemetry(
    uuid: string,
    uiEvent: Record<string, unknown>,
  ): TranscriptRecordInput {
    return record(uuid, 'system', {
      subtype: 'ui_telemetry',
      systemPayload: { uiEvent },
    });
  }

  // 【補足】タイミングフレームを有効にした再生マシンを作るヘルパー。
  function timingMachine() {
    return createTranscriptReplayMachine({ includeTiming: true });
  }

  // 【補足】記録を投入して得た各更新の _meta.timing だけを取り出すヘルパー（タイミング以外の更新は undefined になる）。
  function timings(
    machine: ReturnType<typeof createTranscriptReplayMachine>,
    item: TranscriptRecordInput,
  ) {
    return updates(machine, item).map(
      (update) =>
        (update as unknown as { _meta?: { timing?: Record<string, unknown> } })
          ._meta?.timing,
    );
  }

  // 【補足】指定 id の glob ツール呼び出しを 1 つ持つ assistant 記録を作るヘルパー（呼び出し id の重複・改名の検証に使う）。
  function assistantWithToolCall(
    uuid: string,
    callId: string,
  ): TranscriptRecordInput {
    return record(uuid, 'assistant', {
      message: {
        role: 'model',
        parts: [{ functionCall: { id: callId, name: 'glob', args: {} } }],
      },
    });
  }

  // 【補足】includeTiming を指定しない／false のときはテレメトリ記録から何も出力せず、診断も出さないことを確認する。
  it('emits nothing for telemetry records unless timing is requested', () => {
    const machine = createTranscriptReplayMachine();
    const diagnostics: unknown[] = [];
    const watched = createTranscriptReplayMachine({
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });

    expect(updates(machine, telemetry('t1', API_RESPONSE_EVENT))).toEqual([]);
    expect(updates(watched, telemetry('t2', TOOL_CALL_EVENT))).toEqual([]);
    expect(
      updates(
        createTranscriptReplayMachine({ includeTiming: false }),
        telemetry('t3', API_RESPONSE_EVENT),
      ),
    ).toEqual([]);
    expect(diagnostics).toEqual([]);
  });

  // 【補足】タイミングがオフなら、テレメトリ記録を含む会話と取り除いた会話で、出力も snapshot() も完全一致することを確認する。
  it('leaves the projection byte-identical when timing is off', () => {
    const conversation = [
      record('user-1', 'user', {
        message: { role: 'user', parts: [{ text: 'hi' }] },
      }),
      telemetry('tel-1', API_RESPONSE_EVENT),
      record('assistant-1', 'assistant', {
        message: { role: 'model', parts: [{ text: 'hello' }] },
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      }),
    ];
    const withTelemetry = createTranscriptReplayMachine();
    const withoutTelemetry = createTranscriptReplayMachine();

    const projectedWith = conversation.flatMap((item) =>
      updates(withTelemetry, item),
    );
    const projectedWithout = conversation
      .filter((item) => item.subtype !== 'ui_telemetry')
      .flatMap((item) => updates(withoutTelemetry, item));

    expect(projectedWith).toEqual(projectedWithout);
    expect(withTelemetry.snapshot()).toEqual(withoutTelemetry.snapshot());
  });

  // 【補足】API 応答イベントは空テキストの agent_message_chunk（表示上は何も増えない「不活性な」フレーム）になり、
  // _meta.timing に kind・status・所要時間・TTFT・開始時刻・応答 id・プロンプト id・モデル名が載ることを確認する。
  it('projects a model request as an inert empty-text frame', () => {
    const projected = updates(
      timingMachine(),
      telemetry('tel-1', API_RESPONSE_EVENT),
    );

    expect(projected).toHaveLength(1);
    const update = projected[0] as unknown as {
      sessionUpdate: string;
      content: { type: string; text: string };
      _meta: Record<string, unknown>;
    };
    expect(update.sessionUpdate).toBe('agent_message_chunk');
    expect(update.content).toEqual({ type: 'text', text: '' });
    // The live-vs-replay discriminator must stay absent, or the daemon
    // metrics ring would count these replayed frames as live rounds.
    // 日本語
    // ライブか再生かを見分ける目印（usage）は付けてはならない。付けるとデーモンのメトリクス用リングバッファが
    // 再生されたフレームをライブのラウンドとして数えてしまう。
    expect(update._meta['usage']).toBeUndefined();
    expect(update._meta['timing']).toEqual({
      kind: 'request',
      status: 'ok',
      durationMs: 6544,
      ttftMs: 2344,
      // event.timestamp marks the end of the span. （event.timestamp は区間の終了時刻を表すので、開始時刻 = 終了 − 所要時間。）
      startedAt: Date.parse('2026-07-14T00:00:06.544Z') - 6544,
      responseId: 'chatcmpl-abc',
      promptId: 'session-1########0',
      model: 'qwen3.8-max',
    });
  });

  // 【補足】「最初に画面へ見えるまでのオフセット」（firstVisibleOffsetMs）と、送信起点の TTFT（ttftMs）を別々の値として保持することを確認する。
  it('keeps the first visible offset separate from dispatch-based TTFT', () => {
    expect(
      timings(
        timingMachine(),
        telemetry('tel-1', {
          ...API_RESPONSE_EVENT,
          first_visible_offset_ms: 2544,
        }),
      ),
    ).toMatchObject([{ ttftMs: 2344, firstVisibleOffsetMs: 2544 }]);
  });

  // 【補足】タイミングフレームの出力元（sourceRecordId と _meta.qwenTranscript.sourceRecordIds）がテレメトリ記録自身であることを確認する。
  it('carries the telemetry record as the emission source', () => {
    const emissions = [
      ...timingMachine().project(telemetry('tel-1', API_RESPONSE_EVENT)),
    ];

    expect(emissions).toHaveLength(1);
    expect(emissions[0]!.sourceRecordId).toBe('tel-1');
    expect(
      (
        emissions[0]!.update as unknown as {
          _meta: { qwenTranscript: { sourceRecordIds: string[] } };
        }
      )._meta.qwenTranscript.sourceRecordIds,
    ).toEqual(['tel-1']);
  });

  // 【補足】ツール呼び出しイベントは kind: 'tool' のフレームになり、ツール呼び出し・応答・プロンプトとの対応付けキー
  // （callId・responseId・promptId）とツール名・ステータスが載ることを確認する。
  it('projects a tool call with its correlation keys', () => {
    expect(
      timings(timingMachine(), telemetry('tel-1', TOOL_CALL_EVENT)),
    ).toEqual([
      {
        kind: 'tool',
        durationMs: 16,
        callId: 'call_glob_1',
        toolName: 'glob',
        toolStatus: 'success',
        responseId: 'chatcmpl-abc',
        promptId: 'session-1########0',
      },
    ]);
  });

  // 【補足】記録された started_at があればそれを開始時刻に使い（バッチ完了時のログ時刻から逆算しない）、
  // started_at の無い古い記録では startedAt を付けないことを確認する。
  it('uses recorded tool starts instead of the later batch log timestamp', () => {
    const machine = timingMachine();
    const starts = [1_760_000_000_000, 1_760_000_010_000];
    const frames = starts.flatMap((startedAt, index) =>
      timings(
        machine,
        telemetry(`timed-${index}`, {
          ...TOOL_CALL_EVENT,
          call_id: `timed-${index}`,
          started_at: startedAt,
          duration_ms: 4_000,
        }),
      ),
    );
    expect(
      frames.map((frame) => [frame?.['startedAt'], frame?.['durationMs']]),
    ).toEqual(starts.map((startedAt) => [startedAt, 4_000]));
    const [legacy] = timings(machine, telemetry('legacy', TOOL_CALL_EVENT));
    expect(legacy).not.toHaveProperty('startedAt');
  });

  // 【補足】started_at が負数・NaN・無限大・文字列など不正なら startedAt を付けず、フレーム自体は出すことを確認する。
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '1760000000000'])(
    'omits an invalid recorded tool start: %s',
    (started_at) => {
      const [frame] = timings(
        timingMachine(),
        telemetry('invalid-start', { ...TOOL_CALL_EVENT, started_at }),
      );
      expect(frame).not.toHaveProperty('startedAt');
      expect(frame).toMatchObject({ kind: 'tool', durationMs: 16 });
    },
  );

  // 【補足】応答本文（response_text）・トークン数・ツール引数（function_args）など、会話側に既にある大きなフィールドを
  // タイミングフレームに複製しないことを確認する。
  it('omits bulky recorded fields the conversation already carries', () => {
    const [requestTiming] = timings(
      timingMachine(),
      telemetry('tel-1', API_RESPONSE_EVENT),
    );
    const [toolTiming] = timings(
      timingMachine(),
      telemetry('tel-2', TOOL_CALL_EVENT),
    );

    expect(requestTiming).not.toHaveProperty('response_text');
    expect(requestTiming).not.toHaveProperty('input_token_count');
    expect(toolTiming).not.toHaveProperty('function_args');
  });

  // 【補足】API エラーイベントは status: 'error' のフレームになり、存在しない TTFT を捏造しないことを確認する。
  it('marks a failed request without inventing a TTFT', () => {
    expect(
      timings(
        timingMachine(),
        telemetry('tel-1', {
          'event.name': EVENT_API_ERROR,
          'event.timestamp': '2026-07-14T00:00:02.000Z',
          response_id: 'chatcmpl-err',
          model: 'qwen3.8-max',
          duration_ms: 1200,
          prompt_id: 'session-1########0',
          error_message: 'Request failed with status 429',
          status_code: 429,
        }),
      ),
    ).toEqual([
      {
        kind: 'request',
        status: 'error',
        durationMs: 1200,
        startedAt: Date.parse('2026-07-14T00:00:02.000Z') - 1200,
        responseId: 'chatcmpl-err',
        promptId: 'session-1########0',
        model: 'qwen3.8-max',
      },
    ]);
  });

  // 【補足】サブエージェント内のリクエストでは subagentId を保持し、UI 側でどのサブエージェントの入れ子か判別できるようにすることを確認する。
  it('keeps a subagent identity so nesting can be decoded downstream', () => {
    const subagentPromptId = 'session-1#general-purpose-call_parent#0';
    const [requestTiming] = timings(
      timingMachine(),
      telemetry('tel-1', {
        ...API_RESPONSE_EVENT,
        prompt_id: subagentPromptId,
        subagent_id: 'general-purpose-call_parent',
        subagent_name: 'general-purpose',
        subagent_type: 'general-purpose',
      }),
    );

    expect(requestTiming).toMatchObject({
      kind: 'request',
      promptId: subagentPromptId,
      subagentId: 'general-purpose-call_parent',
    });
  });

  // 【補足】同じ呼び出し id が 2 回使われて 2 つ目が改名された場合、1 つ目が結果で閉じた後のテレメトリは、
  // その id を持つ唯一の保留呼び出し（改名後の id）を指すフレームになることを確認する。
  it('re-points a tool frame at a rewritten call id', () => {
    const machine = timingMachine();
    // Two assistant records reusing one recorded call id: the second
    // allocation collides and the machine rewrites it. Once the first call's
    // result has closed it out, the rewritten one is the only holder of the
    // recorded id left, so the frame must follow it.
    // 日本語
    // 2 つの assistant 記録が 1 つの記録済み呼び出し id を使い回している: 2 回目の割り当てが衝突し、マシンがそれを改名する。
    // 1 つ目の呼び出しが結果で閉じた後は、改名された方がその記録 id を持つ唯一の残りなので、フレームはそれに従わなければならない。
    updates(machine, assistantWithToolCall('assistant-1', 'call_dup'));
    const rewritten = updates(
      machine,
      assistantWithToolCall('assistant-2', 'call_dup'),
    );
    const rewrittenCallId = (rewritten[0] as unknown as { toolCallId: string })
      .toolCallId;
    expect(rewrittenCallId).not.toBe('call_dup');
    updates(
      machine,
      record('result-1', 'tool_result', {
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: { id: 'call_dup', name: 'glob', response: {} },
            },
          ],
        },
        toolCallResult: { callId: 'call_dup', status: 'success' },
      }),
    );

    const [toolTiming] = timings(
      machine,
      telemetry('tel-1', { ...TOOL_CALL_EVENT, call_id: 'call_dup' }),
    );

    expect(toolTiming).toMatchObject({ callId: rewrittenCallId });
  });

  // 【補足】保留中のどの呼び出しとも一致しない id（サブエージェント内部のツール呼び出し）は、そのままの id でフレームを出すことを確認する。
  it('passes a subagent tool id through untouched', () => {
    const machine = timingMachine();
    updates(machine, assistantWithToolCall('assistant-1', 'call_parent'));

    const [toolTiming] = timings(
      machine,
      telemetry('tel-1', { ...TOOL_CALL_EVENT, call_id: 'call_subagent_own' }),
    );

    expect(toolTiming).toMatchObject({ callId: 'call_subagent_own' });
  });

  // 【補足】サブエージェント内のツール（prompt_id がサブエージェント形式）のテレメトリが、同じ生 id を持つ
  // メインセッション側の Agent 呼び出し（改名済み）を横取りしないこと、その後メイン側のテレメトリは対応付けできることを確認する。
  it('never lets a subagent tool claim a main-session call', () => {
    // The shape real data has: `logToolCall` attaches no subagent identity, so
    // only the prompt id marks the round as a subagent's. With a provider that
    // reuses `call_0`, the Agent call is rewritten to `call_0:2` and a tool
    // inside the subagent reports plain `call_0` first.
    // 日本語
    // 実データの形: `logToolCall` はサブエージェントの識別情報を付けないので、そのラウンドがサブエージェントのものだと示すのは
    // プロンプト id だけである。`call_0` を使い回すプロバイダーでは、Agent 呼び出しが `call_0:2` に改名され、
    // サブエージェント内のツールが先に素の `call_0` を報告する。
    const machine = timingMachine();
    updates(machine, assistantWithToolCall('assistant-1', 'call_0'));
    const agentCall = updates(
      machine,
      assistantWithToolCall('assistant-2', 'call_0'),
    );
    const agentCallId = (agentCall[0] as unknown as { toolCallId: string })
      .toolCallId;

    const [subagentTiming] = timings(
      machine,
      telemetry('tel-1', {
        ...TOOL_CALL_EVENT,
        call_id: 'call_0',
        prompt_id: 'session-1#general-purpose-call_0#0',
      }),
    );

    expect(subagentTiming).toMatchObject({ callId: 'call_0' });
    expect(subagentTiming).not.toMatchObject({ callId: agentCallId });

    // And the Agent call's own frame is still free to claim it afterwards.
    // そして Agent 呼び出し自身のフレームは、その後でもまだそれを対応付けられる。
    const [mainTiming] = timings(
      machine,
      telemetry('tel-2', { ...TOOL_CALL_EVENT, call_id: 'call_0' }),
    );
    expect(mainTiming).toMatchObject({ callId: 'call_0' });
  });

  // 【補足】テレメトリが保留呼び出しを対応付ける（claim する）にはツール名の一致が必要であることを確認する。
  // 名前が違う run_shell_command は何も claim せず、続く glob は 1 つ目、さらに次の glob は改名後の 2 つ目を順に claim する。
  it('requires the tool name to agree before claiming a call', () => {
    const machine = timingMachine();
    updates(machine, assistantWithToolCall('assistant-1', 'call_0'));
    const second = updates(
      machine,
      assistantWithToolCall('assistant-2', 'call_0'),
    );
    const rewrittenCallId = (second[0] as unknown as { toolCallId: string })
      .toolCallId;

    const [other] = timings(
      machine,
      telemetry('tel-1', {
        ...TOOL_CALL_EVENT,
        call_id: 'call_0',
        function_name: 'run_shell_command',
      }),
    );

    // Neither allocation is a `run_shell_command`, so nothing is claimed.
    // どちらの割り当ても `run_shell_command` ではないので、何も対応付けられない。
    expect(other).toMatchObject({ callId: 'call_0' });
    const [glob] = timings(
      machine,
      telemetry('tel-2', { ...TOOL_CALL_EVENT, call_id: 'call_0' }),
    );
    expect(glob).toMatchObject({ callId: 'call_0' });
    const [nextGlob] = timings(
      machine,
      telemetry('tel-3', { ...TOOL_CALL_EVENT, call_id: 'call_0' }),
    );
    expect(nextGlob).toMatchObject({ callId: rewrittenCallId });
  });

  // 【補足】所要時間（duration_ms）が欠落・非数値・負数・NaN ならフレームを出さないことを確認する（タイミングとして意味がないため）。
  it.each([
    ['a missing duration', { duration_ms: undefined }],
    ['a non-numeric duration', { duration_ms: '6544' }],
    ['a negative duration', { duration_ms: -1 }],
    ['a NaN duration', { duration_ms: Number.NaN }],
  ])('emits no frame for %s', (_label, overrides) => {
    expect(
      updates(
        timingMachine(),
        telemetry('tel-1', { ...API_RESPONSE_EVENT, ...overrides }),
      ),
    ).toEqual([]);
  });

  // 【補足】タイミング対象外のイベント名（または名前なし）は、フレームも診断も出さずに黙って無視することを確認する。
  it.each([
    ['an unknown event name', { 'event.name': 'qwen-code.user_prompt' }],
    ['a missing event name', { 'event.name': undefined }],
  ])('emits no frame for %s', (_label, overrides) => {
    const diagnostics: unknown[] = [];
    const machine = createTranscriptReplayMachine({
      includeTiming: true,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });

    expect(
      updates(
        machine,
        telemetry('tel-1', { ...API_RESPONSE_EVENT, ...overrides }),
      ),
    ).toEqual([]);
    expect(diagnostics).toEqual([]);
  });

  // 【補足】ペイロード欠落・uiEvent 欠落・uiEvent が非オブジェクトの壊れた記録ではフレームを出さないことを確認する。
  it.each([
    ['a missing payload', undefined],
    ['a payload without uiEvent', {}],
    ['a non-object uiEvent', { uiEvent: 'nope' }],
  ])('emits no frame for %s', (_label, systemPayload) => {
    expect(
      updates(
        timingMachine(),
        record('tel-1', 'system', { subtype: 'ui_telemetry', systemPayload }),
      ),
    ).toEqual([]);
  });

  // 【補足】call_id の無いツール呼び出しイベントは対応付けできないのでフレームを出さないことを確認する。
  it('emits no frame for a tool call without a call id', () => {
    expect(
      updates(
        timingMachine(),
        telemetry('tel-1', { ...TOOL_CALL_EVENT, call_id: undefined }),
      ),
    ).toEqual([]);
  });

  // 【補足】TTFT がリクエスト全体より長い・負・非数値なら TTFT だけを落とし、フレーム自体は残すことを確認する。
  it.each([
    ['a TTFT longer than the request', 9000],
    ['a negative TTFT', -5],
    ['a non-numeric TTFT', '2344'],
  ])('drops %s but keeps the frame', (_label, ttft) => {
    const [requestTiming] = timings(
      timingMachine(),
      telemetry('tel-1', { ...API_RESPONSE_EVENT, ttft_ms: ttft }),
    );

    expect(requestTiming).toMatchObject({ kind: 'request', durationMs: 6544 });
    expect(requestTiming).not.toHaveProperty('ttftMs');
  });

  // 【補足】終了時刻が解析できなければ開始時刻を算出できないので startedAt だけ落とし、フレームは残すことを確認する。
  it('drops an unparsable end time but keeps the frame', () => {
    const [requestTiming] = timings(
      timingMachine(),
      telemetry('tel-1', { ...API_RESPONSE_EVENT, 'event.timestamp': 'nope' }),
    );

    expect(requestTiming).toMatchObject({ kind: 'request', durationMs: 6544 });
    expect(requestTiming).not.toHaveProperty('startedAt');
  });

  // 【補足】未知または非文字列のツールステータスは toolStatus だけを落とし、フレームは残すことを確認する。
  it.each([
    ['an unknown tool status', 'timed_out'],
    ['a non-string tool status', 7],
  ])('drops %s but keeps the frame', (_label, status) => {
    const [toolTiming] = timings(
      timingMachine(),
      telemetry('tel-1', { ...TOOL_CALL_EVENT, status }),
    );

    expect(toolTiming).toMatchObject({ kind: 'tool', callId: 'call_glob_1' });
    expect(toolTiming).not.toHaveProperty('toolStatus');
  });

  // 【補足】API 応答記録と対応する assistant 記録の間でページが分かれても、一括再生と同じタイミングフレームが得られることを確認する。
  it('survives a page split between a request and its assistant record', () => {
    // A backward page may start exactly at the assistant record, stranding
    // its api_response record on the older page. Frames are emitted in place,
    // so splitting there must lose nothing.
    // 日本語
    // 過去方向のページはちょうど assistant 記録から始まることがあり、その api_response 記録が古い方のページに取り残される。
    // フレームはその場で出力されるので、そこで分割しても何も失われてはならない。
    const page = [
      telemetry('tel-1', API_RESPONSE_EVENT),
      record('assistant-1', 'assistant', {
        message: { role: 'model', parts: [{ text: 'hello' }] },
      }),
      telemetry('tel-2', TOOL_CALL_EVENT),
    ];

    const whole = timingMachine();
    const wholeTimings = page.flatMap((item) => timings(whole, item));

    const older = timingMachine();
    const newer = timingMachine();
    const splitTimings = [
      ...timings(older, page[0]!),
      ...page.slice(1).flatMap((item) => timings(newer, item)),
    ];

    expect(splitTimings).toEqual(wholeTimings);
    expect(wholeTimings.filter(Boolean)).toHaveLength(2);
  });

  // 【補足】連続する assistant テキストの間にタイミングフレームが挟まっても、テキストのセグメント id 割り当てが
  // タイミング無しの場合と同じになる（フレームがセグメントを分断しない）ことを確認する。
  it('does not break the assistant text segment it sits inside', () => {
    const conversation = (machine: ReturnType<typeof timingMachine>) => [
      ...updates(
        machine,
        record('assistant-1', 'assistant', {
          message: { role: 'model', parts: [{ text: 'first' }] },
        }),
      ),
      ...updates(machine, telemetry('tel-1', API_RESPONSE_EVENT)),
      ...updates(
        machine,
        record('assistant-2', 'assistant', {
          message: { role: 'model', parts: [{ text: 'second' }] },
        }),
      ),
    ];
    const segmentIds = (projected: ReturnType<typeof conversation>) =>
      projected
        .filter(
          (update) =>
            (update as unknown as { content?: { text?: string } }).content
              ?.text,
        )
        .map(
          (update) =>
            (
              update as unknown as {
                _meta?: { qwenTranscript?: { segmentId?: string } };
              }
            )._meta?.qwenTranscript?.segmentId,
        );

    const withTiming = segmentIds(conversation(timingMachine()));
    const withoutTiming = segmentIds(
      conversation(
        createTranscriptReplayMachine() as ReturnType<typeof timingMachine>,
      ).filter((update) => {
        const meta = (update as unknown as { _meta?: { timing?: unknown } })
          ._meta;
        return meta?.timing === undefined;
      }),
    );

    expect(withTiming).toEqual(withoutTiming);
  });

  // 【補足】リクエストの execution_id がフレームの executionId として保持され、それを持たない古い記録では付かないことを確認する。
  it('preserves request execution identity without creating a visible message', () => {
    const [frame] = timings(
      timingMachine(),
      telemetry('execution-record', {
        ...API_RESPONSE_EVENT,
        execution_id: 'execution-1',
      }),
    );
    expect(frame).toMatchObject({
      executionId: 'execution-1',
      kind: 'request',
    });
    expect(
      timings(timingMachine(), telemetry('legacy', API_RESPONSE_EVENT))[0],
    ).not.toHaveProperty('executionId');
  });

  // 【補足】タイミングがオフなら、テレメトリ記録は持ち越し状態（snapshot）にも一切影響しないことを確認する。
  it('keeps timing frames out of the replay state when it is off', () => {
    const conversation = [
      telemetry('tel-1', API_RESPONSE_EVENT),
      assistantWithToolCall('assistant-1', 'call_glob_1'),
      telemetry('tel-2', TOOL_CALL_EVENT),
    ];
    const off = createTranscriptReplayMachine();
    const withoutTelemetry = createTranscriptReplayMachine();
    for (const item of conversation) {
      updates(off, item);
      if (item.subtype !== 'ui_telemetry') updates(withoutTelemetry, item);
    }

    expect(off.snapshot()).toEqual(withoutTelemetry.snapshot());
  });

  // 【補足】タイミングがオンのときに状態へ加わる変化は、対応付け済みの保留呼び出しに付く timingMatched: true だけであることを確認する。
  it('records only the claim flag in the replay state when it is on', () => {
    // The one state change timing makes: the claimed call is flagged so a
    // later page cannot hand the same allocation a second frame.
    // 日本語
    // タイミングが状態に与える唯一の変化: 対応付けられた呼び出しに印を付け、後のページが同じ割り当てに 2 つ目のフレームを渡せないようにする。
    const conversation = [
      telemetry('tel-1', API_RESPONSE_EVENT),
      assistantWithToolCall('assistant-1', 'call_glob_1'),
      telemetry('tel-2', TOOL_CALL_EVENT),
    ];
    const on = timingMachine();
    const off = createTranscriptReplayMachine();
    for (const item of conversation) {
      updates(on, item);
      updates(off, item);
    }
    const base = off.snapshot();

    expect(on.snapshot()).toEqual({
      ...base,
      pendingToolCalls: base.pendingToolCalls.map((pending) => ({
        ...pending,
        timingMatched: true,
      })),
    });
  });

  // 【補足】開始時刻を記録していないツールイベントからは startedAt を導出しないことを確認する。
  it('derives no tool start time when the record carries none', () => {
    // logToolCall runs in one loop after the whole batch settles, so the
    // recorded timestamp is the batch's end for every tool in it. Subtracting
    // a fast tool's own duration from that would place it just before the
    // batch ended rather than when it ran — so a record written before
    // `started_at_ms` existed gets no start at all.
    // 日本語
    // logToolCall はバッチ全体が確定した後に 1 つのループで実行されるので、記録された時刻はバッチ内のどのツールにとっても
    // バッチの終了時刻になる。そこから速いツール自身の所要時間を引くと、実際に動いた時刻ではなくバッチ終了の直前に
    // 置かれてしまう — だから `started_at_ms` が存在する前に書かれた記録には開始時刻を一切付けない。
    const [toolTiming] = timings(
      timingMachine(),
      telemetry('tel-1', TOOL_CALL_EVENT),
    );

    expect(toolTiming).toMatchObject({ kind: 'tool', durationMs: 16 });
    expect(toolTiming).not.toHaveProperty('startedAt');
  });

  // 【補足】started_at_ms（ツール自身が測った開始時刻）があれば、started_at より優先してそれを startedAt に使うことを確認する。
  it('carries the start time a tool record measured', () => {
    // The shape a scheduled batch leaves behind: this call started at :01 and
    // took 16 ms, but was only logged at :06.560 when its batch settled. The
    // start must be the recorded one, not the log time minus the duration.
    // 日本語
    // スケジュールされたバッチが残す形: この呼び出しは :01 に始まり 16 ms かかったが、バッチが確定した :06.560 になって
    // ようやくログに書かれた。開始時刻は記録された値でなければならず、ログ時刻から所要時間を引いた値ではない。
    const startedAtMs = Date.parse('2026-07-14T00:00:01.000Z');
    const [toolTiming] = timings(
      timingMachine(),
      telemetry('tel-1', {
        ...TOOL_CALL_EVENT,
        started_at_ms: startedAtMs,
        started_at: startedAtMs - 1000,
      }),
    );

    expect(toolTiming).toMatchObject({
      kind: 'tool',
      durationMs: 16,
      startedAt: startedAtMs,
    });
  });

  // 【補足】started_at_ms が負数・NaN・文字列なら startedAt を付けず、フレーム自体は残すことを確認する。
  it.each([
    ['negative', -1],
    ['not a number', Number.NaN],
    ['a string', '2026-07-14T00:00:01.000Z'],
  ])('drops a recorded tool start that is %s', (_label, value) => {
    const [toolTiming] = timings(
      timingMachine(),
      telemetry('tel-1', { ...TOOL_CALL_EVENT, started_at_ms: value }),
    );

    expect(toolTiming).toMatchObject({ kind: 'tool', durationMs: 16 });
    expect(toolTiming).not.toHaveProperty('startedAt');
  });

  // 【補足】ツールと違い、API リクエストは終了時刻 − 所要時間で開始時刻を導出してよいことを確認する。
  it('still derives a start time for a request', () => {
    // A request is logged the moment its own stream ends, so the subtraction
    // is sound there.
    // 日本語
    // リクエストは自分のストリームが終わった瞬間にログされるので、そこでは引き算が正しく成り立つ。
    const [requestTiming] = timings(
      timingMachine(),
      telemetry('tel-1', API_RESPONSE_EVENT),
    );

    expect(requestTiming).toMatchObject({
      startedAt: Date.parse('2026-07-14T00:00:06.544Z') - 6544,
    });
  });

  // 【補足】成功以外（確認で拒否、実行前に取り消し、未知のステータス）で所要時間が 0 のツールは、
  // 実測値ではなくプレースホルダーなのでフレームを出さないことを確認する。
  it.each([
    ['denied at confirmation', 'error'],
    ['cancelled before it ran', 'cancelled'],
    ['an unrecognized status', 'timed_out'],
  ])('emits no tool frame for a zero duration on %s', (_label, status) => {
    // `ToolCallEvent` writes 0 when a call never ran, so a zero on anything
    // but a success is a placeholder rather than a measurement.
    // 日本語
    // `ToolCallEvent` は呼び出しが実行されなかったとき 0 を書くので、成功以外での 0 は測定値ではなくプレースホルダーである。
    expect(
      updates(
        timingMachine(),
        telemetry('tel-1', {
          ...TOOL_CALL_EVENT,
          duration_ms: 0,
          status,
        }),
      ),
    ).toEqual([]);
  });

  // 【補足】成功したツールの所要時間 0（非常に速かった）は実測値としてフレームに残すことを確認する。
  it('keeps a zero duration reported by a successful tool', () => {
    const [toolTiming] = timings(
      timingMachine(),
      telemetry('tel-1', { ...TOOL_CALL_EVENT, duration_ms: 0 }),
    );

    expect(toolTiming).toMatchObject({ kind: 'tool', durationMs: 0 });
  });

  // 【補足】失敗・取り消しでも、開始時刻（started_at_ms または started_at）が記録されていれば実際に実行が始まった証拠なので、
  // 所要時間 0・開始時刻・ステータス付きのフレームを出すことを確認する。
  // `[startField]: …` は計算されたプロパティ名（computed property name）で、変数の値をキー名に使う構文。
  it.each([
    ['error', 'started_at_ms'],
    ['cancelled', 'started_at_ms'],
    ['error', 'started_at'],
    ['cancelled', 'started_at'],
  ] as const)(
    'keeps measured zero duration and status for %s with recorded %s',
    (status, startField) => {
      const [toolTiming] = timings(
        timingMachine(),
        telemetry('measured-zero', {
          ...TOOL_CALL_EVENT,
          duration_ms: 0,
          [startField]: 1_760_000_000_000,
          status,
        }),
      );
      expect(toolTiming).toMatchObject({
        kind: 'tool',
        durationMs: 0,
        startedAt: 1_760_000_000_000,
        toolStatus: status,
      });
    },
  );

  // 【補足】開始時刻が不正な値なら「実測の 0」とはみなさず、取り消し・所要時間 0 のフレームは出さないことを確認する。
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '1760000000000'])(
    'does not treat an invalid start as measured zero timing: %s',
    (started_at) => {
      expect(
        timings(
          timingMachine(),
          telemetry('invalid-zero', {
            ...TOOL_CALL_EVENT,
            duration_ms: 0,
            started_at,
            status: 'cancelled',
          }),
        ),
      ).toEqual([]);
    },
  );

  // 【補足】同じ記録 id の呼び出しが 2 つあるとき、テレメトリは割り当て順に 1 件ずつ claim する
  // （1 件目は元の id、2 件目は改名後の id）ことを確認する。
  it('consumes duplicate recorded ids in allocation order', () => {
    // Two calls recorded under one id: the first keeps it, the second is
    // rewritten. Each telemetry record must claim its own allocation.
    // 日本語
    // 1 つの id で記録された 2 つの呼び出し: 1 つ目はその id を保持し、2 つ目は改名される。各テレメトリ記録は自分の割り当てを対応付けなければならない。
    const machine = timingMachine();
    updates(machine, assistantWithToolCall('assistant-1', 'call_dup'));
    const second = updates(
      machine,
      assistantWithToolCall('assistant-2', 'call_dup'),
    );
    const rewrittenCallId = (second[0] as unknown as { toolCallId: string })
      .toolCallId;
    expect(rewrittenCallId).not.toBe('call_dup');

    const first = timings(
      machine,
      telemetry('tel-1', { ...TOOL_CALL_EVENT, call_id: 'call_dup' }),
    );
    const next = timings(
      machine,
      telemetry('tel-2', { ...TOOL_CALL_EVENT, call_id: 'call_dup' }),
    );

    expect(first[0]).toMatchObject({ callId: 'call_dup' });
    expect(next[0]).toMatchObject({ callId: rewrittenCallId });
  });

  // 【補足】改名情報（rawCallId）が snapshot() に保存され、JSON 往復（シリアライズ／デシリアライズ）後の次ページでも
  // テレメトリを正しい割り当てに対応付けられることを確認する。
  it('resolves a rewritten id from a telemetry record on a later page', () => {
    // A page can end right after the assistant record, leaving the tool's
    // telemetry for the next one, which replays from the serialized state.
    // 日本語
    // ページは assistant 記録の直後で終わることがあり、ツールのテレメトリは次のページに回る。次のページはシリアライズされた状態から再生する。
    const first = timingMachine();
    updates(first, assistantWithToolCall('assistant-1', 'call_dup'));
    const rewritten = updates(
      first,
      assistantWithToolCall('assistant-2', 'call_dup'),
    );
    const rewrittenCallId = (rewritten[0] as unknown as { toolCallId: string })
      .toolCallId;

    const carried = JSON.parse(
      JSON.stringify(first.snapshot()),
    ) as TranscriptReplayStateV1;
    expect(carried.pendingToolCalls).toContainEqual(
      expect.objectContaining({ rawCallId: 'call_dup' }),
    );

    const next = createTranscriptReplayMachine({
      includeTiming: true,
      initialState: carried,
    });
    const firstFrame = timings(
      next,
      telemetry('tel-1', { ...TOOL_CALL_EVENT, call_id: 'call_dup' }),
    );
    const secondFrame = timings(
      next,
      telemetry('tel-2', { ...TOOL_CALL_EVENT, call_id: 'call_dup' }),
    );

    expect(firstFrame[0]).toMatchObject({ callId: 'call_dup' });
    expect(secondFrame[0]).toMatchObject({ callId: rewrittenCallId });
  });

  // 【補足】MCP ブリッジのラッパーツール（name: 'tool_call'、args.name に実際のツール名）を同じ id で 2 回呼んだ場合、
  // 実ツール名（resolvedToolName）と元 id（rawCallId）が状態に保存され、次ページのテレメトリ（function_name は実ツール名）が
  // 割り当て順に正しい呼び出しへ対応付けられることを確認する。
  it('pairs reused bridge call ids with resolved tool names across page state', () => {
    const first = timingMachine();
    const target = 'mcp__yuque__yuque_whoami';
    const starts = ['assistant-1', 'assistant-2'].map((uuid) =>
      updates(
        first,
        record(uuid, 'assistant', {
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'bridge-dup',
                  name: 'tool_call',
                  args: { name: target, arguments: {} },
                },
              },
            ],
          },
        }),
      ),
    );
    const callIds = starts.map(
      (items) => (items[0] as unknown as { toolCallId: string }).toolCallId,
    );
    expect(callIds[0]).not.toBe(callIds[1]);
    const carried = JSON.parse(
      JSON.stringify(first.snapshot()),
    ) as TranscriptReplayStateV1;
    expect(carried.pendingToolCalls).toEqual([
      expect.objectContaining({
        toolName: 'tool_call',
        resolvedToolName: target,
      }),
      expect.objectContaining({
        toolName: 'tool_call',
        resolvedToolName: target,
        rawCallId: 'bridge-dup',
      }),
    ]);
    const next = createTranscriptReplayMachine({
      includeTiming: true,
      initialState: carried,
    });
    const frames = [515, 42].map(
      (duration_ms, index) =>
        timings(
          next,
          telemetry(`bridge-timing-${index}`, {
            ...TOOL_CALL_EVENT,
            call_id: 'bridge-dup',
            function_name: target,
            duration_ms,
          }),
        )[0],
    );
    expect(frames).toMatchObject([
      { callId: callIds[0], toolName: target, durationMs: 515 },
      { callId: callIds[1], toolName: target, durationMs: 42 },
    ]);
  });

  // 【補足】前ページで既に claim 済み（timingMatched）の呼び出しを、次ページのテレメトリが再び claim しないことを確認する。
  it('does not re-claim a call already matched on an earlier page', () => {
    const first = timingMachine();
    updates(first, assistantWithToolCall('assistant-1', 'call_dup'));
    updates(first, assistantWithToolCall('assistant-2', 'call_dup'));
    timings(
      first,
      telemetry('tel-1', { ...TOOL_CALL_EVENT, call_id: 'call_dup' }),
    );

    const carried = JSON.parse(
      JSON.stringify(first.snapshot()),
    ) as TranscriptReplayStateV1;
    const next = createTranscriptReplayMachine({
      includeTiming: true,
      initialState: carried,
    });
    const [later] = timings(
      next,
      telemetry('tel-2', { ...TOOL_CALL_EVENT, call_id: 'call_dup' }),
    );

    expect(later).not.toMatchObject({ callId: 'call_dup' });
  });

  // 【補足】core 側のテレメトリイベント名定数の値を固定する。名前が変わると保存済み記録との照合が壊れるため、変更をテストで検知する。
  it('pins the telemetry event names to core', () => {
    expect([EVENT_API_RESPONSE, EVENT_API_ERROR, EVENT_TOOL_CALL]).toEqual([
      'qwen-code.api_response',
      'qwen-code.api_error',
      'qwen-code.tool_call',
    ]);
  });
});

// 【補足】（describe 外のトップレベルのテスト）ラッパーツール名 'tool_call' のまま記録された（実ツール名に解決されていない）
// テレメトリでも、snapshot() 経由の再開後に、重複 id の呼び出し（duplicate と duplicate:2）へ割り当て順に対応付けられることを確認する。
it('keeps raw wrapper timings attached to distinct replay ids across snapshots', () => {
  const initial = createTranscriptReplayMachine({ includeTiming: true });
  const calls = ['first', 'second'].flatMap((uuid) =>
    updates(
      initial,
      record(uuid, 'assistant', {
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'duplicate',
                name: 'tool_call',
                args: { name: 'mcp__server__lookup', arguments: {} },
              },
            },
          ],
        },
      }),
    ),
  );
  expect(calls).toMatchObject([
    { toolCallId: 'duplicate' },
    { toolCallId: 'duplicate:2' },
  ]);
  const resumed = createTranscriptReplayMachine({
    includeTiming: true,
    initialState: JSON.parse(JSON.stringify(initial.snapshot())),
  });
  const timings = [800, 900].flatMap((durationMs, index) =>
    updates(
      resumed,
      record(`timing-${index}`, 'system', {
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': EVENT_TOOL_CALL,
            call_id: 'duplicate',
            function_name: 'tool_call',
            status: 'cancelled',
            duration_ms: durationMs,
          },
        },
      }),
    ),
  );
  expect(timings).toMatchObject([
    { _meta: { timing: { callId: 'duplicate', durationMs: 800 } } },
    { _meta: { timing: { callId: 'duplicate:2', durationMs: 900 } } },
  ]);
});

// 【補足】displayText を持つ goal_runtime 記録は、既存ターン内に差し込まれたテキストとして source: 'goal_runtime' 付きで再生されることを確認する
// （前半の「displayText の無い内部プロンプトは再生しない」テストとの対比）。
it('marks goal runtime text as injected within the existing turn', () => {
  const machine = createTranscriptReplayMachine();
  expect(
    updates(
      machine,
      record('goal', 'user', {
        subtype: 'goal_runtime',
        systemPayload: { displayText: 'Continue the goal' },
        message: { role: 'user', parts: [{ text: 'Continue the goal' }] },
      }),
    ),
  ).toMatchObject([{ _meta: { source: 'goal_runtime' } }]);
});

// 【補足】Issue #16171: 巨大なファイル編集結果（元ファイル全文と新ファイル全文を含む resultDisplay）を
// そのまま tool_call_update に載せると、イベントログや再生が肥大化する問題の回帰テスト。
// createTranscriptToolCallResultUpdate() が core の compactToolResultDisplayForRecording() で表示を縮約し、
// ライブ送出と、保存済み（既に縮約済み）記録からのコールド再生とで同じ更新になることを確認する。
describe('createTranscriptToolCallResultUpdate display compaction (#16171)', () => {
  // 【補足】テストで参照するフィールドだけを持つ、tool_call_update の簡易な型ビュー。
  interface ToolResultUpdateView {
    sessionUpdate: string;
    toolCallId: string;
    status: string;
    content: Array<{
      type: string;
      content?: { type?: string; text?: string };
      oldText?: string;
      newText?: string;
      path?: string;
    }>;
    rawOutput?: unknown;
  }

  // 【補足】createTranscriptToolCallResultUpdate() を呼び、結果を上の型ビューとして扱うためのラッパー。
  function resultUpdate(options: {
    toolName: string;
    callId: string;
    success: boolean;
    resultDisplay?: unknown;
  }): ToolResultUpdateView {
    return createTranscriptToolCallResultUpdate(
      options,
    ) as unknown as ToolResultUpdateView;
  }

  // 【補足】約 20 万文字（39 文字 × 5000 行）のファイルの 1 行だけを変更した、巨大な編集結果の表示データを作る。
  function largeFileDiffDisplay() {
    const line = 'const value = computeSomething(input);\n';
    const originalContent = line.repeat(5_000);
    return {
      fileDiff:
        '-const value = computeSomething(input);\n' +
        '+const value = computeSomethingElse(input);\n',
      fileName: 'big.ts',
      filePath: '/repo/big.ts',
      originalContent,
      newContent: originalContent.replace(
        'computeSomething',
        'computeSomethingElse',
      ),
    };
  }

  // 【補足】巨大ファイルの編集結果が 1 万文字未満に収まり、ファイル中央部の内容がどこにも残らないこと、
  // 差分の代わりに「保存セッションにはプレビューのみ」という説明テキストになり、rawOutput はファイル名と差分だけになることを確認する。
  it('bounds a large-file edit result instead of carrying whole file contents', () => {
    const display = largeFileDiffDisplay();
    const update = resultUpdate({
      toolName: 'edit',
      callId: 'edit-1',
      success: true,
      resultDisplay: display,
    });

    expect(update).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'edit-1',
      status: 'completed',
    });
    const serialized = JSON.stringify(update);
    expect(serialized.length).toBeLessThan(10_000);
    // A slice from the omitted middle of the file must not survive anywhere
    // in the update (diff content or rawOutput).
    // 日本語
    // ファイル中央の省略部分から取った断片が、更新のどこにも（差分の内容にも rawOutput にも）残ってはならない。
    expect(serialized).not.toContain(
      display.originalContent.slice(20_000, 20_200),
    );
    expect(update.content[0]?.type).toBe('content');
    expect(update.content[0]?.content?.text).toContain(
      'Saved session preview only for big.ts',
    );
    expect(update.rawOutput).toEqual({
      fileName: 'big.ts',
      fileDiff: display.fileDiff,
    });
  });

  // 【補足】小さな差分は縮約されず、diff コンテンツと rawOutput がバイト単位でそのまま保たれることを確認する。
  it('keeps a small diff byte-for-byte intact', () => {
    const display = {
      fileDiff: '-a\n+b\n',
      fileName: 'small.ts',
      originalContent: 'a\n',
      newContent: 'b\n',
    };
    const update = resultUpdate({
      toolName: 'edit',
      callId: 'edit-2',
      success: true,
      resultDisplay: display,
    });

    expect(update.content).toEqual([
      { type: 'diff', path: 'small.ts', oldText: 'a\n', newText: 'b\n' },
    ]);
    expect(update.rawOutput).toEqual(display);
  });

  // 【補足】記録時に既に上限内へ切り詰められた（truncatedForSession: true の）表示を再度通しても、
  // ライブで生の表示から作った更新と同じ content と rawOutput になる（ライブ＝コールド再生）ことを確認する。
  it('matches cold replay: an already-sanitized display yields the same update', () => {
    const display = largeFileDiffDisplay();
    const live = resultUpdate({
      toolName: 'edit',
      callId: 'edit-3',
      success: true,
      resultDisplay: display,
    });
    // The shape the recorder persists for the same edit: fields brought
    // under the limits and marked truncatedForSession. Cold replay feeds
    // exactly this back through the same builder after a restart.
    // 日本語
    // 同じ編集について記録側（recorder）が永続化する形: 各フィールドを上限内に収め、truncatedForSession の印を付けたもの。
    // コールド再生は再起動後にまさにこれを同じビルダーへ通す。
    const sanitized = {
      ...display,
      originalContent: 'x'.repeat(16_000),
      newContent: 'y'.repeat(16_000),
      truncatedForSession: true,
      fileDiffLength: display.fileDiff.length,
      originalContentLength: display.originalContent.length,
      newContentLength: display.newContent.length,
      fileDiffTruncated: false,
      originalContentTruncated: true,
      newContentTruncated: true,
    };
    const cold = resultUpdate({
      toolName: 'edit',
      callId: 'edit-3',
      success: true,
      resultDisplay: sanitized,
    });

    expect(cold.content).toEqual(live.content);
    expect(cold.rawOutput).toEqual(live.rawOutput);
  });

  // 【補足】差分自体が大きすぎる場合は rawOutput を丸ごと省き、「完全な差分は保存履歴から省略」という説明テキストにすることを確認する。
  it('drops rawOutput entirely when the diff itself is oversized', () => {
    const display = { ...largeFileDiffDisplay(), fileDiff: 'x'.repeat(60_000) };
    const update = resultUpdate({
      toolName: 'edit',
      callId: 'edit-4',
      success: true,
      resultDisplay: display,
    });

    expect(update.rawOutput).toBeUndefined();
    expect(update.content[0]?.content?.text).toContain(
      'Full diff omitted from saved session history for big.ts',
    );
    expect(JSON.stringify(update).length).toBeLessThan(10_000);
  });

  // 【補足】差分以外（シェル出力などの文字列表示）も、巨大なら上限内に切り詰めることを確認する。
  it('bounds oversized non-diff displays too', () => {
    const update = resultUpdate({
      toolName: 'shell',
      callId: 'shell-1',
      success: true,
      resultDisplay: 'out\n'.repeat(50_000),
    });

    expect(typeof update.rawOutput).toBe('string');
    expect((update.rawOutput as string).length).toBeLessThan(40_000);
  });
});
