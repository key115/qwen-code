/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./resumeHistoryUtils.ts の単体テスト。
// セッション再開（--resume / /resume / ブランチ切替）時に、ディスク上のチャット記録（ChatRecord、
// JSONL 由来）を TUI 表示用の HistoryItem 配列へ変換する buildResumedHistoryItems() を中心に、
// 折りたたみ（collapse）ポリシー、suppressOnRestore の除去、プロンプト数カウンタの初期値計算を検証する。
// 主な観点:
//   - ユーザー発話はモデル向けに加工されたテキスト（フックの注入文脈、@ ファイル展開など）ではなく、
//     ユーザーが実際に入力した表示用テキスト（displayText）で復元されること。
//   - ツール呼び出しと結果が tool_group にまとまり、ライブ実行時と同じ見た目・状態になること。
//   - 巻き戻し（rewind）で使う promptId の対応付けが、表示文字列に左右されず ID ベースで行われること。
// テストでは i18n の翻訳が読み込まれないため、t() は英語原文を返す。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  applyCollapsePolicyAndSummary,
  buildResumedHistoryItems,
  stripSuppressOnRestore,
  expandCollapsedHistory,
  computeResumedPromptCountSeed,
  computeResumedUserTurnCount,
} from './resumeHistoryUtils.js';
import { MessageType, ToolCallStatus } from '../types.js';
import { buildApiHistoryFromConversation } from '@qwen-code/qwen-code-core';
import { computeApiTruncationIndex } from './historyMapping.js';
import { SUPERSEDED_FINDINGS_MESSAGE } from './findings-coalescing.js';
import type {
  AnyDeclarativeTool,
  Config,
  ChatRecord,
  ConversationRecord,
  FindingsResultDisplay,
  GoalSnapshotV2,
  ResumedSessionData,
} from '@qwen-code/qwen-code-core';
import type { Part } from '@google/genai';
import type { HistoryItem } from '../types.js';
import { MAX_INLINE_IMAGES_PER_ITEM } from './inline-image-parts.js';

// 【補足】ツールレジストリだけを持つ偽の Config を作る。ツール名から AnyDeclarativeTool を引けるので、
// 表示名（displayName）や説明文（getDescription）を tool_group に反映できる。
// 空オブジェクトを渡すと「ツールが見つからない」状況を再現できる。
const makeConfig = (tools: Record<string, AnyDeclarativeTool>) =>
  ({
    getToolRegistry: () => ({
      getTool: (name: string) => tools[name],
    }),
  }) as unknown as Config;

describe('resumeHistoryUtils', () => {
  // 【補足】mockTool は 'replace' ツールの最小モック。build() が返す invocation の getDescription() が
  // tool_group の description 欄（例: 'Mocked description'）になる。
  let mockTool: AnyDeclarativeTool;

  beforeEach(() => {
    const mockInvocation = {
      getDescription: () => 'Mocked description',
    };

    mockTool = {
      name: 'replace',
      displayName: 'Replace',
      description: 'Replace text',
      build: vi.fn().mockReturnValue(mockInvocation),
    } as unknown as AnyDeclarativeTool;
  });

  it('restores lifecycle cards without per-turn Goal bookkeeping', () => {
    // 【補足】Goal（長期目標）機能の状態記録（goal_state）のうち、create/complete/clear のような
    // ライフサイクルの節目だけをカードとして復元し、ターンごとの内部記帳（turn_finished）は表示しないことを検証する。
    // ID は baseTimestamp(100) + 連番で振られる。
    const goal: NonNullable<GoalSnapshotV2['goal']> = {
      goalId: 'goal-1',
      revision: 1,
      objective: 'ship the feature',
      status: 'active',
      evidenceCursor: { recordId: 'goal-create' },
      turnCount: 0,
      activeTimeMs: 0,
      tokensUsed: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const goalRecord = (
      uuid: string,
      cause: 'create' | 'turn_finished' | 'complete' | 'clear',
      snapshotGoal: GoalSnapshotV2['goal'],
    ) => ({
      uuid,
      type: 'system' as const,
      subtype: 'goal_state',
      systemPayload: {
        v: 2,
        cause,
        snapshot: { v: 2, activity: 'idle', goal: snapshotGoal },
      },
    });
    const completeGoal = {
      ...goal,
      status: 'complete' as const,
      turnCount: 2,
      lastReason: 'verified',
    };
    const conversation = {
      messages: [
        goalRecord('goal-create', 'create', goal),
        goalRecord('goal-turn', 'turn_finished', { ...goal, turnCount: 1 }),
        goalRecord('goal-complete', 'complete', completeGoal),
        goalRecord('goal-clear', 'clear', null),
      ],
    } as unknown as ConversationRecord;

    const items = buildResumedHistoryItems(
      { conversation } as ResumedSessionData,
      makeConfig({}),
      100,
    );

    expect(items).toMatchObject([
      { id: 101, type: 'goal_state', cause: 'create' },
      {
        id: 102,
        type: 'goal_state',
        cause: 'complete',
        snapshot: { goal: { status: 'complete', lastReason: 'verified' } },
      },
      {
        id: 103,
        type: 'goal_state',
        cause: 'clear',
        snapshot: { goal: null },
      },
    ]);
  });

  it('suppresses checkpoint bookkeeping cards after a verifier rejection', () => {
    // 【補足】検証者（verifier）が完了を却下した後に続くチェックポイント記録など、内容が変わらない
    // 記帳的な状態更新は表示せず、利用者にとって意味のある変化（却下・利用上限到達）だけをカードにすることを検証する。
    const goal: NonNullable<GoalSnapshotV2['goal']> = {
      goalId: 'goal-1',
      revision: 1,
      objective: 'ship the feature',
      status: 'active',
      evidenceCursor: { recordId: 'goal-create' },
      turnCount: 0,
      activeTimeMs: 0,
      tokensUsed: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const goalRecord = (
      uuid: string,
      cause:
        | 'create'
        | 'turn_finished'
        | 'verifier_reject'
        | 'checkpoint'
        | 'usage_limited',
      snapshotGoal: GoalSnapshotV2['goal'],
    ) => ({
      uuid,
      type: 'system' as const,
      subtype: 'goal_state',
      systemPayload: {
        v: 2,
        cause,
        snapshot: { v: 2, activity: 'idle', goal: snapshotGoal },
      },
    });
    const turned = {
      ...goal,
      turnCount: 1,
      activeTimeMs: 10,
      tokensUsed: 0,
      updatedAt: 2,
    };
    const rejected = {
      ...turned,
      lastReason: 'More work remains',
      activeTimeMs: 20,
      tokensUsed: 0,
      updatedAt: 3,
    };
    const checkpointed = {
      ...rejected,
      evidenceCursor: { recordId: 'checkpoint-1' },
      evidenceCheckpoint: {
        checkpointId: 'checkpoint-1',
        createdAt: 4,
        claims: [
          {
            id: 'checkpoint-1:1',
            proofKind: 'delivered_output' as const,
            claim: 'The feature was delivered.',
            sourceRefs: ['assistant-1'],
          },
        ],
      },
      activeTimeMs: 30,
      tokensUsed: 0,
      updatedAt: 4,
    };
    const limited = {
      ...checkpointed,
      status: 'usage_limited' as const,
      lastReason: 'provider failed',
      activeTimeMs: 40,
      tokensUsed: 0,
      updatedAt: 5,
    };
    const conversation = {
      messages: [
        goalRecord('goal-create', 'create', goal),
        goalRecord('goal-turn', 'turn_finished', turned),
        goalRecord('goal-reject', 'verifier_reject', rejected),
        goalRecord('goal-reject-checkpoint', 'verifier_reject', checkpointed),
        goalRecord('goal-checkpoint', 'checkpoint', checkpointed),
        goalRecord('goal-limited', 'usage_limited', limited),
      ],
    } as unknown as ConversationRecord;

    const items = buildResumedHistoryItems(
      { conversation } as ResumedSessionData,
      makeConfig({}),
      100,
    );

    expect(items).toMatchObject([
      { id: 101, type: 'goal_state', cause: 'create' },
      {
        id: 102,
        type: 'goal_state',
        cause: 'verifier_reject',
        snapshot: { goal: { lastReason: 'More work remains' } },
      },
      {
        id: 103,
        type: 'goal_state',
        cause: 'usage_limited',
        snapshot: { goal: { status: 'usage_limited' } },
      },
    ]);
  });

  it('does not replay internal Goal runtime prompts as user history', () => {
    // 【補足】Goal 実行時にシステムが自動で送る内部プロンプト（subtype: goal_runtime）は
    // type: 'user' だがユーザーの発言ではないため、ユーザー行として復元しない。
    const conversation = {
      messages: [
        {
          type: 'user',
          subtype: 'goal_runtime',
          uuid: 'goal-runtime',
          message: {
            parts: [{ text: 'Continue working on the active Goal.' }],
          },
        },
        {
          type: 'user',
          uuid: 'user',
          message: { parts: [{ text: 'real user prompt' }] },
        },
      ],
    } as unknown as ConversationRecord;

    expect(
      buildResumedHistoryItems(
        { conversation } as ResumedSessionData,
        makeConfig({}),
        100,
      ),
    ).toMatchObject([{ type: 'user', text: 'real user prompt' }]);
  });

  it('inserts a history-gap divider before the gap child record', () => {
    // The gap child is the first reachable record; the notice sits above it and
    // states the earlier history could not be recovered.
    // 日本語
    // 欠落（gap）の直後の子レコードが、たどれる最初のレコードになる。案内メッセージはその上に置かれ、
    // それより前の履歴は復元できなかったことを伝える。
    // 【補足】historyGaps は記録ファイルの親子リンク（parentUuid）が途切れた箇所の情報。
    const conversation = {
      messages: [
        {
          type: 'user',
          uuid: 'b1',
          message: { parts: [{ text: 'first surviving turn' } as Part] },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
      historyGaps: [{ childUuid: 'b1', missingParentUuid: 'gone' }],
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, makeConfig({}), 1_000);

    expect(items).toHaveLength(2);
    expect(items[0].type).toBe(MessageType.INFO);
    // Test locale has no translations loaded → t() returns the English source.
    // テスト用ロケールには翻訳が読み込まれていないので、t() は英語原文を返す。
    const text = (items[0] as { text: string }).text;
    expect(text).toContain('History gap');
    expect(text).toContain('could not be recovered');
    expect(items[1]).toMatchObject({
      type: 'user',
      text: 'first surviving turn',
    });
  });

  it('does not pair a pre-gap @-command with the post-gap user turn', () => {
    // Defense-in-depth: reconstructHistory truncates to the tail island, so a
    // pre-gap at_command is normally never replayed (the gap child is the first
    // record). But convertToHistoryItems must stay robust if a divider ever
    // lands with an unconsumed at_command buffered — the post-gap user turn must
    // NOT inherit the pre-gap @file reads.
    // 日本語
    // 多重防御（defense-in-depth）: reconstructHistory は末尾の連続した島（tail island）まで切り詰めるので、
    // 欠落前の at_command は通常再生されない（欠落の子が最初のレコードになる）。それでも、未消費の
    // at_command がバッファに残った状態で区切り線が入る場合に備えて、convertToHistoryItems は堅牢で
    // なければならない。欠落後のユーザーターンが欠落前の @ファイル読み込みを引き継いではならない。
    const conversation = {
      messages: [
        {
          type: 'system',
          subtype: 'at_command',
          uuid: 'a1',
          systemPayload: {
            userText: 'pre-gap @old.ts summarize',
            filesRead: ['/pre/old.ts'],
            status: 'success',
          },
        },
        {
          type: 'user',
          uuid: 'b1',
          message: { parts: [{ text: 'post-gap message' } as Part] },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
      historyGaps: [{ childUuid: 'b1', missingParentUuid: 'gone' }],
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, makeConfig({}), 1_000);

    // Divider, then the post-gap user turn as authored — no @-command text
    // leaked in, no file-read tool group synthesized.
    // 日本語
    // 区切り線の後に、入力されたとおりの欠落後のユーザーターンが来る。@ コマンドのテキストは
    // 漏れ込まず、ファイル読み込みの tool_group も合成されない。
    const texts = items.map((i) => (i as { text?: string }).text ?? '');
    expect(texts.some((t) => t.includes('pre-gap @old.ts'))).toBe(false);
    expect(items.some((i) => i.type === 'tool_group')).toBe(false);
    const userItem = items.find((i) => i.type === 'user') as { text: string };
    expect(userItem.text).toBe('post-gap message');
  });

  it('does not suppress a post-gap Goal lifecycle card with the pre-gap baseline', () => {
    // The gap swallowed the pause record, so the post-gap resume snapshot is
    // shape-equal to the pre-gap create snapshot; the gap boundary must reset
    // the displayed baseline so the resume card is not treated as
    // bookkeeping.
    // 日本語
    // 欠落によって一時停止（pause）の記録が失われたため、欠落後の再開（resume）スナップショットが
    // 欠落前の作成（create）スナップショットと同じ形になっている。欠落の境界で表示上の基準（baseline）を
    // リセットしないと、再開カードが記帳扱いされて消えてしまう。
    const goal: NonNullable<GoalSnapshotV2['goal']> = {
      goalId: 'goal-1',
      revision: 1,
      objective: 'ship the feature',
      status: 'active',
      evidenceCursor: { recordId: 'goal-create' },
      turnCount: 0,
      activeTimeMs: 0,
      tokensUsed: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const goalRecord = (
      uuid: string,
      cause: 'create' | 'resume',
      snapshotGoal: GoalSnapshotV2['goal'],
    ) => ({
      uuid,
      type: 'system' as const,
      subtype: 'goal_state',
      systemPayload: {
        v: 2,
        cause,
        snapshot: { v: 2, activity: 'idle', goal: snapshotGoal },
      },
    });
    const conversation = {
      messages: [
        goalRecord('goal-create', 'create', goal),
        goalRecord('goal-resume', 'resume', goal),
      ],
    } as unknown as ConversationRecord;

    const items = buildResumedHistoryItems(
      {
        conversation,
        historyGaps: [
          { childUuid: 'goal-resume', missingParentUuid: 'goal-pause' },
        ],
      } as ResumedSessionData,
      makeConfig({}),
      100,
    );

    expect(items.filter((item) => item.type === 'goal_state')).toMatchObject([
      { cause: 'create' },
      { cause: 'resume' },
    ]);
  });

  describe('UserPromptSubmit hook context provenance', () => {
    // 【補足】UserPromptSubmit フックがユーザーのプロンプトに付け足した文脈（hook context）は、
    // <qwen:user-prompt-submit-context> タグで囲まれた末尾パーツとしてモデルに送られる。
    // 再開時にこれをユーザーの発言として表示しないための、優先順位とフォールバックを検証する:
    //   1. 記録された displayText があればそれを使う（空文字でも隠しテキストへはフォールバックしない）。
    //   2. displayText が無い場合、末尾パーツ全体がタグ形式なら取り除く。
    //   3. ユーザーが自分でタグ文字列を書いた場合（途中に含む・唯一のパーツ）は残す。
    //   4. タグの無い旧形式の記録は、全パーツを改行で連結する。
    // buildUserItems は 1 件の記録から履歴項目を作るヘルパー。
    const tagged =
      '<qwen:user-prompt-submit-context>\ninjected hook context\n</qwen:user-prompt-submit-context>';

    const buildUserItems = (record: Record<string, unknown>) => {
      const conversation = {
        messages: [record],
      } as unknown as ConversationRecord;
      const session: ResumedSessionData = {
        conversation,
      } as ResumedSessionData;
      return buildResumedHistoryItems(session, makeConfig({}), 1_000);
    };

    it('prefers recorded displayText over the augmented parts', () => {
      const items = buildUserItems({
        type: 'user',
        promptId: 'prompt-1',
        message: { parts: [{ text: 'my prompt' }, { text: tagged }] },
        systemPayload: {
          displayText: 'my prompt',
          hookContext: 'injected hook context',
        },
      });
      expect(items).toEqual([
        {
          id: 1_001,
          type: 'user',
          text: 'my prompt',
          promptId: 'prompt-1',
        },
      ]);
    });

    it('does not fall back to hidden text when displayText is empty', () => {
      const items = buildUserItems({
        type: 'user',
        message: { parts: [{ text: 'internal channel instructions' }] },
        systemPayload: { displayText: '', hookContext: '' },
      });
      expect(items).toEqual([]);
    });

    it('prefers displayText over the tag-strip fallback', () => {
      // Fixture where the two branches disagree: without displayText the
      // tag-strip path would expose the middle "expanded extra" part.
      // 日本語
      // 2 つの分岐で結果が食い違うフィクスチャ。displayText が無ければ、タグ除去の経路では
      // 中間の "expanded extra" パーツが表示されてしまう。
      const items = buildUserItems({
        type: 'user',
        message: {
          parts: [
            { text: 'my prompt' },
            { text: 'expanded extra' },
            { text: tagged },
          ],
        },
        systemPayload: {
          displayText: 'my prompt',
          hookContext: 'injected hook context',
        },
      });
      expect(items).toEqual([{ id: 1_001, type: 'user', text: 'my prompt' }]);
    });

    it('strips a trailing whole-part tagged block when no displayText is recorded', () => {
      const items = buildUserItems({
        type: 'user',
        message: { parts: [{ text: 'my prompt' }, { text: tagged }] },
      });
      expect(items).toEqual([{ id: 1_001, type: 'user', text: 'my prompt' }]);
    });

    it('keeps user-authored text that merely contains the tag', () => {
      const items = buildUserItems({
        type: 'user',
        message: { parts: [{ text: `quote: ${tagged} end` }] },
      });
      expect(items).toEqual([
        { id: 1_001, type: 'user', text: `quote: ${tagged} end` },
      ]);
    });

    it('keeps a sole part that matches the tag shape (user-authored)', () => {
      const items = buildUserItems({
        type: 'user',
        message: { parts: [{ text: tagged }] },
      });
      expect(items).toEqual([{ id: 1_001, type: 'user', text: tagged }]);
    });

    it('falls back to raw concatenation for legacy bare-injected records', () => {
      const items = buildUserItems({
        type: 'user',
        message: {
          parts: [{ text: 'my prompt' }, { text: 'bare injected context' }],
        },
      });
      expect(items).toEqual([
        {
          id: 1_001,
          type: 'user',
          text: 'my prompt\nbare injected context',
        },
      ]);
    });

    it('prefers at_command userText even when the paired user record has a trailing tagged part', () => {
      // 【補足】@file のような @ コマンドでは、直前の at_command 記録の userText（ユーザーが入力した原文）を
      // 表示に使い、ファイル内容で展開されたモデル向けテキストやフック文脈は表示しない。
      const conversation = {
        messages: [
          {
            type: 'system',
            subtype: 'at_command',
            systemPayload: {
              userText: '@file.ts summarize this',
              filesRead: ['/tmp/file.ts'],
              status: 'success',
            },
          },
          {
            type: 'user',
            message: {
              parts: [{ text: 'expanded model prompt' }, { text: tagged }],
            },
          },
        ],
      } as unknown as ConversationRecord;
      const items = buildResumedHistoryItems(
        { conversation } as ResumedSessionData,
        makeConfig({}),
        1_000,
      );
      const userItem = items.find((i) => i.type === 'user') as { text: string };
      expect(userItem.text).toBe('@file.ts summarize this');
      expect(userItem.text).not.toContain('qwen:user-prompt-submit-context');
    });

    it('strips a trailing tagged part when at_command userText is absent', () => {
      const conversation = {
        messages: [
          {
            type: 'system',
            subtype: 'at_command',
            systemPayload: {
              filesRead: ['/tmp/file.ts'],
              status: 'success',
            },
          },
          {
            type: 'user',
            message: {
              parts: [{ text: 'my prompt' }, { text: tagged }],
            },
          },
        ],
      } as unknown as ConversationRecord;
      const items = buildResumedHistoryItems(
        { conversation } as ResumedSessionData,
        makeConfig({}),
        1_000,
      );
      const userItem = items.find((i) => i.type === 'user') as { text: string };
      expect(userItem.text).toBe('my prompt');
    });
  });

  it('converts conversation into history items with incremental ids', () => {
    // 【補足】基本形: user → assistant（テキスト + functionCall）→ tool_result の記録が、
    // user / gemini（モデル応答）/ tool_group の 3 項目に変換され、ID が baseTimestamp+1 から連番になる。
    // assistant の timestamp は数値（ミリ秒）に変換される。
    const conversation = {
      messages: [
        {
          type: 'user',
          message: { parts: [{ text: 'Hello' } as Part] },
        },
        {
          type: 'assistant',
          timestamp: '2026-01-15T14:30:00.000Z',
          message: {
            parts: [
              { text: 'Hi there' } as Part,
              {
                functionCall: {
                  id: 'call-1',
                  name: 'replace',
                  args: { old: 'a', new: 'b' },
                },
              } as unknown as Part,
            ],
          },
        },
        {
          type: 'tool_result',
          toolCallResult: {
            callId: 'call-1',
            resultDisplay: 'All set',
            status: 'success',
          },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const baseTimestamp = 1_000;
    const items = buildResumedHistoryItems(
      session,
      makeConfig({ replace: mockTool }),
      baseTimestamp,
    );

    expect(items).toEqual([
      { id: baseTimestamp + 1, type: 'user', text: 'Hello' },
      {
        id: baseTimestamp + 2,
        type: 'gemini',
        text: 'Hi there',
        timestamp: new Date('2026-01-15T14:30:00.000Z').getTime(),
      },
      {
        id: baseTimestamp + 3,
        type: 'tool_group',
        tools: [
          {
            callId: 'call-1',
            name: 'Replace',
            description: 'Mocked description',
            args: { old: 'a', new: 'b' },
            resultDisplay: 'All set',
            status: ToolCallStatus.Success,
            confirmationDetails: undefined,
          },
        ],
      },
    ]);
  });

  it('restores mid-turn user messages from display text', () => {
    // 【補足】ツール実行中にユーザーが送った追加メッセージ（mid_turn_user_message）は、
    // モデル向けの接頭辞付きテキストではなく displayText で復元し、sentToModel: false を付ける。
    const conversation = {
      messages: [
        {
          type: 'tool_result',
          toolCallResult: {
            callId: 'call-1',
            resultDisplay: 'All set',
            status: 'success',
          },
        },
        {
          type: 'user',
          subtype: 'mid_turn_user_message',
          message: {
            parts: [
              {
                text: '\n[User message received during tool execution]: save logs',
              } as Part,
            ],
          },
          systemPayload: { displayText: 'save logs' },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(
      session,
      makeConfig({ replace: mockTool }),
      20,
    );

    expect(items).toContainEqual({
      id: 21,
      type: 'user',
      text: 'save logs',
      sentToModel: false,
    });
  });

  it('restores media-reference mid-turn messages as an attachment placeholder', () => {
    // Image-only mid-turn messages are recorded with an empty displayText and
    // attachmentReferences; resuming must not fall back to the raw internal prefix.
    // 日本語
    // 画像だけの割り込みメッセージは、空の displayText と attachmentReferences（添付への参照）付きで
    // 記録される。再開時に内部用の生の接頭辞へフォールバックしてはならない。
    const conversation = {
      messages: [
        {
          type: 'user',
          subtype: 'mid_turn_user_message',
          message: {
            parts: [
              {
                text: '\n[User message received during tool execution]: ',
              } as Part,
            ],
          },
          systemPayload: {
            displayText: '',
            attachmentReferences: [
              {
                type: 'image',
                attachmentId: 'image-1',
                mimeType: 'image/png',
                size: 8,
              },
            ],
          },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(
      session,
      makeConfig({ replace: mockTool }),
      40,
    );

    expect(items).toContainEqual({
      id: 41,
      type: 'user',
      text: '[User message with attachments]',
      sentToModel: false,
    });
  });

  it('restores media-reference ordinary user messages as an attachment placeholder', () => {
    // Image-only prompts are recorded with an empty displayText and
    // attachmentReferences; resuming must keep the prompt visible instead of
    // dropping it from the restored history.
    // 日本語
    // 画像だけのプロンプトは、空の displayText と attachmentReferences 付きで記録される。
    // 再開時には、復元履歴から消すのではなくプロンプトを表示し続けなければならない。
    const conversation = {
      messages: [
        {
          type: 'user',
          message: {
            parts: [
              {
                inlineData: { mimeType: 'image/png', data: 'aW1n' },
              } as Part,
            ],
          },
          systemPayload: {
            displayText: '',
            hookContext: '',
            attachmentReferences: [
              {
                type: 'image',
                attachmentId: 'image-1',
                mimeType: 'image/png',
                size: 8,
              },
            ],
          },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, makeConfig({}), 50);

    expect(items).toEqual([
      {
        id: 51,
        type: 'user',
        text: '[User message with attachments]',
      },
    ]);
  });

  it('restores a Mod’s own prompt as the row naming the Mod, asUser or not', () => {
    // 【補足】Mod（拡張的な自動化の仕組み）が送ったプロンプト（provenance: 'mod_prompt'）は、
    // ユーザー行ではなく「Mod lint: ...」という通知（notification）行として復元する。asUser の有無にかかわらず同じ。
    const framed = (text: string) => ({
      parts: [
        { text: `<qwen:mod-prompt mod="lint">\n${text}\n</qwen:mod-prompt>` },
      ],
    });
    const conversation = {
      messages: [
        {
          type: 'user',
          provenance: 'mod_prompt',
          promptId: 'prompt-2',
          message: framed('List the TODOs'),
          systemPayload: {
            displayText: 'List the TODOs',
            hookContext: '',
            mod: 'lint',
          },
        },
        {
          type: 'user',
          provenance: 'mod_prompt',
          message: { parts: [{ text: 'Say done' }] },
          systemPayload: {
            displayText: 'Say done',
            hookContext: '',
            mod: 'lint',
            asUser: true,
          },
        },
      ],
    } as unknown as ConversationRecord;

    const items = buildResumedHistoryItems(
      { conversation } as ResumedSessionData,
      makeConfig({}),
      30,
    );

    expect(items).toEqual([
      { id: 31, type: 'notification', text: 'Mod lint: List the TODOs' },
      { id: 32, type: 'notification', text: 'Mod lint: Say done' },
    ]);
  });

  it('restores ordinary user messages from clean display text', () => {
    // 【補足】通常のユーザー発話も、展開済みテキストやフック文脈ではなく displayText（入力された原文）で復元する。
    const conversation = {
      messages: [
        {
          type: 'user',
          message: {
            parts: [
              { text: 'expanded model prompt' } as Part,
              {
                text: [
                  '<qwen:user-prompt-submit-context>',
                  'hook-only context',
                  '</qwen:user-prompt-submit-context>',
                ].join('\n'),
              } as Part,
            ],
          },
          systemPayload: {
            displayText: 'raw @file prompt',
            hookContext: 'hook-only context',
          },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, makeConfig({}), 30);

    expect(items).toEqual([
      {
        id: 31,
        type: 'user',
        text: 'raw @file prompt',
      },
    ]);
  });

  it('projects the user turn when legacy @-command metadata has no userText', () => {
    // 【補足】旧形式の at_command 記録に userText が無い場合でも、ユーザーターン自体は表示する。
    // その際も末尾のフック文脈は取り除く。
    const conversation = {
      messages: [
        {
          type: 'system',
          subtype: 'at_command',
          systemPayload: { filesRead: [], status: 'success' },
        },
        {
          type: 'user',
          message: {
            parts: [
              { text: 'expanded model prompt' } as Part,
              {
                text: [
                  '<qwen:user-prompt-submit-context>',
                  'hook-only context',
                  '</qwen:user-prompt-submit-context>',
                ].join('\n'),
              } as Part,
            ],
          },
        },
      ],
    } as unknown as ConversationRecord;

    const items = buildResumedHistoryItems(
      { conversation } as ResumedSessionData,
      makeConfig({}),
      30,
    );

    expect(items.find((item) => item.type === 'user')).toMatchObject({
      text: 'expanded model prompt',
    });
    expect(JSON.stringify(items)).not.toContain('hook-only context');
  });

  it('strips a complete final hook-context part without metadata', () => {
    // 【補足】メタデータ（systemPayload）が無くても、末尾パーツ全体がタグ付きフック文脈なら取り除く。
    const conversation = {
      messages: [
        {
          type: 'user',
          message: {
            parts: [
              { text: 'user prompt' } as Part,
              {
                text: [
                  '<qwen:user-prompt-submit-context>',
                  'hook-only context',
                  '</qwen:user-prompt-submit-context>',
                ].join('\n'),
              } as Part,
            ],
          },
        },
      ],
    } as unknown as ConversationRecord;

    const items = buildResumedHistoryItems(
      { conversation } as ResumedSessionData,
      makeConfig({}),
      30,
    );

    expect(items).toEqual([{ id: 31, type: 'user', text: 'user prompt' }]);
  });

  it('keeps legacy bare hook context when no reliable boundary exists', () => {
    // 【補足】タグが無い旧形式のフック文脈は、どこまでがユーザー入力か判別できないため、そのまま残す。
    const conversation = {
      messages: [
        {
          type: 'user',
          message: {
            parts: [
              { text: 'user prompt' } as Part,
              { text: 'legacy bare hook context' } as Part,
            ],
          },
        },
      ],
    } as unknown as ConversationRecord;

    const items = buildResumedHistoryItems(
      { conversation } as ResumedSessionData,
      makeConfig({}),
      30,
    );

    expect(items).toEqual([
      {
        id: 31,
        type: 'user',
        text: 'user prompt\nlegacy bare hook context',
      },
    ]);
  });

  it('does not fall back to model-facing text for empty display metadata', () => {
    // 【補足】displayText が空と明示されている場合、モデル向けテキストを表示に使わず項目自体を出さない。
    const conversation = {
      messages: [
        {
          type: 'user',
          message: {
            parts: [
              {
                text: [
                  '<qwen:user-prompt-submit-context>',
                  'hook-only context',
                  '</qwen:user-prompt-submit-context>',
                ].join('\n'),
              } as Part,
            ],
          },
          systemPayload: {
            displayText: '',
            hookContext: 'hook-only context',
          },
        },
      ],
    } as unknown as ConversationRecord;

    const items = buildResumedHistoryItems(
      { conversation } as ResumedSessionData,
      makeConfig({}),
      30,
    );

    expect(items).toEqual([]);
  });

  it('marks tool results as error, omits thought text, and falls back when tool is missing', () => {
    // 【補足】3 点を検証する:
    //   - 思考（thought）パーツは通常の再開表示では出さない。
    //   - レジストリに無いツール（unknown_tool）は、元の名前・空の説明で表示する（フォールバック）。
    //   - status: 'error' の結果は ToolCallStatus.Error になる。
    const conversation = {
      messages: [
        {
          type: 'assistant',
          timestamp: '2026-01-15T15:00:00.000Z',
          message: {
            parts: [
              {
                text: 'should be skipped',
                thought: { subject: 'hidden' },
              } as unknown as Part,
              { text: 'visible text' } as Part,
              {
                functionCall: {
                  id: 'missing-call',
                  name: 'unknown_tool',
                  args: { foo: 'bar' },
                },
              } as unknown as Part,
            ],
          },
        },
        {
          type: 'tool_result',
          toolCallResult: {
            callId: 'missing-call',
            resultDisplay: { summary: 'failure' },
            status: 'error',
          },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, makeConfig({}));

    expect(items).toEqual([
      {
        id: expect.any(Number),
        type: 'gemini',
        text: 'visible text',
        timestamp: new Date('2026-01-15T15:00:00.000Z').getTime(),
      },
      {
        id: expect.any(Number),
        type: 'tool_group',
        tools: [
          {
            callId: 'missing-call',
            name: 'unknown_tool',
            description: '',
            args: { foo: 'bar' },
            resultDisplay: { summary: 'failure' },
            status: ToolCallStatus.Error,
            confirmationDetails: undefined,
          },
        ],
      },
    ]);
  });

  it('keeps thought text in standalone previews without config', () => {
    // 【補足】config=null で呼ぶのはセッション選択画面のプレビュー（SessionPreview.tsx）。
    // その場合は思考テキストも gemini_thought 項目として表示する。
    const conversation = {
      messages: [
        {
          type: 'assistant',
          timestamp: '2026-01-15T16:00:00.000Z',
          message: {
            parts: [
              {
                text: 'preview thought',
                thought: true,
              } as unknown as Part,
              { text: 'visible text' } as Part,
            ],
          },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, null);

    expect(items).toEqual([
      {
        id: expect.any(Number),
        type: 'gemini_thought',
        text: 'preview thought',
      },
      {
        id: expect.any(Number),
        type: 'gemini',
        text: 'visible text',
        timestamp: new Date('2026-01-15T16:00:00.000Z').getTime(),
      },
    ]);
  });

  it('flushes pending tool groups before subsequent user messages', () => {
    // 【補足】結果の記録が無いままのツール呼び出しは、次のユーザー発話の前に tool_group として確定させる
    // （flush）。結果が無いので成功扱いにはせず Error 状態にする。
    const conversation = {
      messages: [
        {
          type: 'assistant',
          message: {
            parts: [
              {
                functionCall: {
                  id: 'call-2',
                  name: 'replace',
                  args: { target: 'a' },
                },
              } as unknown as Part,
            ],
          },
        },
        {
          type: 'user',
          message: { parts: [{ text: 'next user message' } as Part] },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(
      session,
      makeConfig({ replace: mockTool }),
      10,
    );

    expect(items[0]).toEqual({
      id: 11,
      type: 'tool_group',
      tools: [
        {
          callId: 'call-2',
          name: 'Replace',
          description: 'Mocked description',
          args: { target: 'a' },
          resultDisplay: undefined,
          status: ToolCallStatus.Error,
          confirmationDetails: undefined,
        },
      ],
    });
    expect(items[1]).toEqual({
      id: 12,
      type: 'user',
      text: 'next user message',
    });
  });

  it('replays slash command history items (e.g., /about) on resume', () => {
    // 【補足】スラッシュコマンドは invocation（入力）と result（出力）の 2 つの記録で保存される。
    // 入力はユーザー行、出力は記録された outputHistoryItems（ここでは about 情報）として再生する。
    const conversation = {
      messages: [
        {
          type: 'system',
          subtype: 'slash_command',
          systemPayload: {
            phase: 'invocation',
            rawCommand: '/about',
          },
        },
        {
          type: 'system',
          subtype: 'slash_command',
          systemPayload: {
            phase: 'result',
            rawCommand: '/about',
            outputHistoryItems: [
              {
                type: 'about',
                systemInfo: {
                  cliVersion: '1.2.3',
                  osPlatform: 'darwin',
                  osArch: 'arm64',
                  osRelease: 'test',
                  nodeVersion: '20.x',
                  npmVersion: '10.x',
                  sandboxEnv: 'none',
                  modelVersion: 'qwen',
                  selectedAuthType: 'none',
                  ideClient: 'none',
                  sessionId: 'abc',
                  memoryUsage: '0 MB',
                },
              },
            ],
          },
        },
        {
          type: 'assistant',
          timestamp: '2026-01-15T17:00:00.000Z',
          message: { parts: [{ text: 'Follow-up' } as Part] },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, makeConfig({}), 5);

    expect(items).toEqual([
      { id: 6, type: 'user', text: '/about' },
      {
        id: 7,
        type: 'about',
        systemInfo: expect.objectContaining({ cliVersion: '1.2.3' }),
      },
      {
        id: 8,
        type: 'gemini',
        text: 'Follow-up',
        timestamp: new Date('2026-01-15T17:00:00.000Z').getTime(),
      },
    ]);
  });

  it('preserves model-sent slash command metadata on resume', () => {
    // 【補足】モデルにも送られたコマンド（sentToModel: true）は、その値と promptId を保持して復元する。
    // promptId は後で巻き戻し位置を特定するのに使う。
    const conversation = {
      messages: [
        {
          type: 'system',
          subtype: 'slash_command',
          promptId: 'session########3',
          systemPayload: {
            phase: 'invocation',
            rawCommand: '/filecmd',
            sentToModel: true,
          },
        },
        {
          type: 'assistant',
          timestamp: '2026-01-15T18:00:00.000Z',
          message: { parts: [{ text: 'Follow-up' } as Part] },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, makeConfig({}), 20);

    expect(items).toEqual([
      {
        id: 21,
        type: 'user',
        text: '/filecmd',
        sentToModel: true,
        promptId: 'session########3',
      },
      {
        id: 22,
        type: 'gemini',
        text: 'Follow-up',
        timestamp: new Date('2026-01-15T18:00:00.000Z').getTime(),
      },
    ]);
  });

  it('skips hidden slash command invocations but replays their results on resume', () => {
    // 【補足】hiddenInvocation のコマンド入力は表示しないが、その結果（info 行）は再生する。
    const conversation = {
      messages: [
        {
          type: 'system',
          subtype: 'slash_command',
          systemPayload: {
            phase: 'invocation',
            rawCommand: '/model',
            sentToModel: false,
            hiddenInvocation: true,
          },
        },
        {
          type: 'system',
          subtype: 'slash_command',
          systemPayload: {
            phase: 'result',
            rawCommand: '/model',
            outputHistoryItems: [
              { type: 'info', text: 'Kept model as qwen3-max' },
            ],
          },
        },
        {
          type: 'assistant',
          timestamp: '2026-01-15T19:00:00.000Z',
          message: { parts: [{ text: 'Follow-up' } as Part] },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, makeConfig({}), 40);

    expect(items).toEqual([
      { id: 41, type: 'info', text: 'Kept model as qwen3-max' },
      {
        id: 42,
        type: 'gemini',
        text: 'Follow-up',
        timestamp: new Date('2026-01-15T19:00:00.000Z').getTime(),
      },
    ]);
  });

  it('preserves local-only slash command metadata on resume', () => {
    // 【補足】ローカルだけで完結したコマンド（sentToModel: false）はその値を保持する。
    const conversation = {
      messages: [
        {
          type: 'system',
          subtype: 'slash_command',
          systemPayload: {
            phase: 'invocation',
            rawCommand: '/about',
            sentToModel: false,
          },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, makeConfig({}), 30);

    expect(items).toEqual([
      { id: 31, type: 'user', text: '/about', sentToModel: false },
    ]);
  });

  it('omits sentToModel for legacy slash command records', () => {
    // 【補足】旧形式の記録（sentToModel なし）や、boolean でない壊れた値の場合は、プロパティ自体を付けない。
    const conversation = {
      messages: [
        {
          type: 'system',
          subtype: 'slash_command',
          systemPayload: {
            phase: 'invocation',
            rawCommand: '/legacy',
          },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, makeConfig({}), 40);

    expect(items).toEqual([{ id: 41, type: 'user', text: '/legacy' }]);
    expect(items[0]).not.toHaveProperty('sentToModel');
  });

  it('omits corrupted non-boolean sentToModel metadata on resume', () => {
    const conversation = {
      messages: [
        {
          type: 'system',
          subtype: 'slash_command',
          systemPayload: {
            phase: 'invocation',
            rawCommand: '/filecmd',
            sentToModel: 'true',
          },
        },
      ],
    } as unknown as ConversationRecord;

    const session: ResumedSessionData = {
      conversation,
    } as ResumedSessionData;

    const items = buildResumedHistoryItems(session, makeConfig({}), 50);

    expect(items).toEqual([{ id: 51, type: 'user', text: '/filecmd' }]);
    expect(items[0]).not.toHaveProperty('sentToModel');
  });

  // The current Core recorder flattens assistant output before persistence.
  // This fixture covers the parser for records written by a compatible writer.
  // 日本語
  // 現在の Core の記録処理（recorder）は、保存前にアシスタントの出力を平坦化（flatten）する。
  // このフィクスチャは、互換性のある別の書き手が記録したレコードに対するパーサーを検証する。
  it('parses persisted assistant text and images in their original order', () => {
    // 【補足】テキスト → 画像 → テキストの順が保たれ、最初が gemini、続きが gemini_content 項目になる。
    const conversation = {
      messages: [
        {
          type: 'assistant',
          timestamp: '2026-01-15T19:00:00.000Z',
          message: {
            parts: [
              { text: 'before' } as Part,
              {
                inlineData: {
                  data: 'aW1hZ2U=',
                  mimeType: 'image/png',
                  displayName: 'chart.png',
                },
              } as Part,
              { text: 'after' } as Part,
            ],
          },
        },
      ],
    } as unknown as ConversationRecord;

    const items = buildResumedHistoryItems(
      { conversation } as ResumedSessionData,
      makeConfig({}),
      100,
    );

    expect(items).toEqual([
      {
        id: 101,
        type: 'gemini',
        text: 'before',
        timestamp: new Date('2026-01-15T19:00:00.000Z').getTime(),
      },
      {
        id: 102,
        type: 'gemini_content',
        text: '',
        images: [
          {
            data: 'aW1hZ2U=',
            mimeType: 'image/png',
          },
        ],
      },
      { id: 103, type: 'gemini_content', text: 'after' },
    ]);
  });

  it('caps persisted assistant images and retains the overflow count', () => {
    // 【補足】1 項目あたりの画像数は MAX_INLINE_IMAGES_PER_ITEM までに制限し、超過分は
    // omittedImageCount（省略数）として残す。大量の画像で表示が重くなるのを防ぐため。
    const images = Array.from(
      { length: MAX_INLINE_IMAGES_PER_ITEM + 2 },
      (_, index) => ({
        data: Buffer.from(`restored-image-${index}`).toString('base64'),
        mimeType: 'image/png',
      }),
    );
    const conversation = {
      messages: [
        {
          type: 'assistant',
          timestamp: '2026-01-15T19:00:00.000Z',
          message: {
            parts: images.map((inlineData) => ({ inlineData })),
          },
        },
      ],
    } as unknown as ConversationRecord;

    const items = buildResumedHistoryItems(
      { conversation } as ResumedSessionData,
      makeConfig({}),
    ).filter(
      (item) => item.type === 'gemini' || item.type === 'gemini_content',
    );

    expect(items.flatMap((item) => item.images ?? [])).toEqual(
      images.slice(0, MAX_INLINE_IMAGES_PER_ITEM),
    );
    expect(items.at(-1)).toMatchObject({
      type: 'gemini_content',
      text: '',
      omittedImageCount: 2,
    });
  });

  it('restores images nested in persisted tool response parts', () => {
    // 【補足】ツール応答（functionResponse）の中に入れ子になった画像も、tool_group のツールの images に復元する。
    const conversation = {
      messages: [
        {
          type: 'assistant',
          message: {
            parts: [
              {
                functionCall: {
                  id: 'call-image',
                  name: 'replace',
                  args: {},
                },
              } as unknown as Part,
            ],
          },
        },
        {
          type: 'tool_result',
          toolCallResult: {
            callId: 'call-image',
            resultDisplay: 'Generated chart',
            status: 'success',
            responseParts: [
              {
                functionResponse: {
                  id: 'call-image',
                  name: 'replace',
                  response: { output: 'Generated chart' },
                  parts: [
                    {
                      inlineData: {
                        data: 'dG9vbC1pbWFnZQ==',
                        mimeType: 'image/webp',
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    } as unknown as ConversationRecord;

    const items = buildResumedHistoryItems(
      { conversation } as ResumedSessionData,
      makeConfig({ replace: mockTool }),
      200,
    );

    expect(items).toEqual([
      {
        id: 201,
        type: 'tool_group',
        tools: [
          expect.objectContaining({
            callId: 'call-image',
            images: [
              {
                data: 'dG9vbC1pbWFnZQ==',
                mimeType: 'image/webp',
              },
            ],
          }),
        ],
      },
    ]);
  });

  describe('raw args on resume (ui.showToolCallArgs)', () => {
    // 【補足】ui.showToolCallArgs 設定で表示するツールの生の引数（args）が、再開時にも復元されることを検証する。
    // Extract<Union, {...}> はユニオン型から条件に合う型だけを取り出す型ユーティリティ。
    type ToolGroupItem = Extract<HistoryItem, { type: 'tool_group' }>;

    it('carries the persisted functionCall args onto the display object', () => {
      const editTool = {
        name: 'replace',
        displayName: 'Edit',
        description: 'Edit a file',
        build: vi.fn().mockReturnValue({ getDescription: () => 'a.ts' }),
      } as unknown as AnyDeclarativeTool;

      const conversation = {
        messages: [
          {
            type: 'assistant',
            message: {
              parts: [
                {
                  functionCall: {
                    id: 'call-1',
                    name: 'replace',
                    args: { file_path: 'a.ts', old_string: 'x' },
                  },
                } as unknown as Part,
              ],
            },
          },
        ],
      } as unknown as ConversationRecord;

      const items = buildResumedHistoryItems(
        { conversation } as ResumedSessionData,
        makeConfig({ replace: editTool }),
        10,
      );
      const tool = (
        items.find((i) => i.type === 'tool_group') as ToolGroupItem | undefined
      )?.tools[0];

      // A resumed session must show the same args row as a live one.
      // 再開したセッションでも、ライブ実行時と同じ引数の行を表示しなければならない。
      expect(tool?.description).toBe('a.ts');
      expect(tool?.args).toEqual({ file_path: 'a.ts', old_string: 'x' });
    });
  });

  it('does not render an unpaired sibling as successful when only selected A has a real result', () => {
    // 【補足】1 つの応答で 2 つの edit を呼び、片方（h11a-edit）だけに結果がある記録。
    // 結果の無い兄弟（h11a-edit-b）を成功扱いにしてはならない（Error 状態・結果表示なし）。
    // 実際には実行されていないかもしれない編集を「成功」と見せると誤解を招くため。
    const messages = [
      {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'h11a-edit',
                name: 'edit',
                args: {
                  file_path: '/test/workspace/owned-a.txt',
                  old_string: 'H11A_ORIGINAL_BYTES',
                  new_string: 'H11A_EDITED_BYTES',
                },
              },
            },
            {
              functionCall: {
                id: 'h11a-edit-b',
                name: 'edit',
                args: {
                  file_path: '/test/workspace/owned-b.txt',
                  old_string: 'H11A_B_ORIGINAL_BYTES',
                  new_string: 'H11A_B_EDITED_BYTES',
                },
              },
            },
          ],
        },
      },
      {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'h11a-edit',
                name: 'edit',
                response: {
                  output:
                    'The file: /test/workspace/owned-a.txt has been updated. Showing lines 1-2 of 2 from the edited file:\n\n---\n\nH11A_EDITED_BYTES\n\n\nH11A_REAL_EDIT_A_NEW2',
                },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'h11a-edit',
          status: 'success',
          resultDisplay: {
            fileDiff:
              'Index: owned-a.txt\n===================================================================\n--- owned-a.txt\tCurrent\n+++ owned-a.txt\tProposed\n@@ -1,1 +1,1 @@\n-H11A_ORIGINAL_BYTES\n+H11A_EDITED_BYTES\n',
            fileName: 'owned-a.txt',
            filePath: '/test/workspace/owned-a.txt',
            originalContent: 'H11A_ORIGINAL_BYTES\n',
            newContent: 'H11A_EDITED_BYTES\n',
            diffStat: {
              model_added_lines: 1,
              model_removed_lines: 1,
              model_added_chars: 17,
              model_removed_chars: 19,
              user_added_lines: 0,
              user_removed_lines: 0,
              user_added_chars: 0,
              user_removed_chars: 0,
            },
          },
          executionStatus: 'success',
          artifacts: [
            {
              title: 'owned-a.txt',
              kind: 'file',
              storage: 'workspace',
              workspacePath: 'owned-a.txt',
              mimeType: 'text/plain',
              sizeBytes: 18,
              updateOnly: true,
            },
          ],
        },
      },
    ] as unknown as ConversationRecord['messages'];
    const items = buildResumedHistoryItems(
      { conversation: { messages } } as ResumedSessionData,
      makeConfig({ edit: mockTool }),
      10,
    );
    const groups = items.filter(
      (item): item is Extract<HistoryItem, { type: 'tool_group' }> =>
        item.type === 'tool_group',
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].tools).toHaveLength(2);
    const selected = groups[0].tools.find(
      (tool) => tool.callId === 'h11a-edit',
    );
    const sibling = groups[0].tools.find(
      (tool) => tool.callId === 'h11a-edit-b',
    );
    expect(selected?.status).toBe(ToolCallStatus.Success);
    expect(selected?.resultDisplay).toEqual(
      messages[1].toolCallResult?.resultDisplay,
    );
    expect(sibling?.status).toBe(ToolCallStatus.Error);
    expect(sibling?.resultDisplay).toBeUndefined();
    expect(sibling?.detailedDisplay).toBeUndefined();
    expect(sibling?.args).toEqual(
      messages[0].message?.parts?.[1].functionCall?.args,
    );
  });

  describe('detailedDisplay (§4.9 Ctrl+O full detail on resume)', () => {
    // 【補足】Ctrl+O で表示する詳細出力（detailedDisplay）を再開時にも復元するかどうかの規則を検証する。
    // ライブ実行時と同じ条件（読み取り系ツール、かつ成功時のみ）で作られることが要点。
    type ToolGroupItem = Extract<HistoryItem, { type: 'tool_group' }>;
    const firstTool = (items: HistoryItem[]) =>
      (items.find((i) => i.type === 'tool_group') as ToolGroupItem | undefined)
        ?.tools[0];

    // detailedDisplay is only derived for collapsible (read/search/list) tools,
    // so use a read tool here (displayName 'Read File' → 'read' category) — an
    // edit/write tool would correctly yield `undefined` under the gate.
    // 日本語
    // detailedDisplay は折りたたみ可能な（read/search/list 系の）ツールでしか作られないので、
    // ここでは read ツールを使う（displayName 'Read File' → 'read' カテゴリ）。edit/write ツールだと
    // この条件により正しく `undefined` になってしまう。
    const readTool = {
      name: 'read_file',
      displayName: 'Read File',
      description: 'Read a file',
      build: vi.fn().mockReturnValue({ getDescription: () => 'read' }),
    } as unknown as AnyDeclarativeTool;

    // 【補足】read_file の呼び出し 1 件と、引数で渡した tool_result 記録から履歴を作るヘルパー。
    const buildWithToolResult = (toolResult: Record<string, unknown>) => {
      const conversation = {
        messages: [
          {
            type: 'assistant',
            message: {
              parts: [
                {
                  functionCall: { id: 'call-1', name: 'read_file', args: {} },
                } as unknown as Part,
              ],
            },
          },
          { type: 'tool_result', ...toolResult },
        ],
      } as unknown as ConversationRecord;
      return buildResumedHistoryItems(
        { conversation } as ResumedSessionData,
        makeConfig({ read_file: readTool }),
        10,
      );
    };

    it('derives detailedDisplay from toolCallResult.responseParts', () => {
      // 【補足】記録された responseParts の出力が詳細表示になり、要約表示（resultDisplay）や
      // 画像変換の通知（visionBridgeNotice）もそのまま残る。
      const items = buildWithToolResult({
        toolCallResult: {
          callId: 'call-1',
          resultDisplay: 'Read 1 file',
          visionBridgeNotice: 'Converted image via qwen3-vl-plus.',
          status: 'success',
          responseParts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'replace',
                response: { output: 'FULL FILE CONTENTS' },
              },
            },
          ],
        },
      });
      const tool = firstTool(items);
      expect(tool?.resultDisplay).toBe('Read 1 file');
      expect(tool?.visionBridgeNotice).toBe(
        'Converted image via qwen3-vl-plus.',
      );
      expect(tool?.detailedDisplay).toBe('FULL FILE CONTENTS');
    });

    it('falls back to message.parts when responseParts is absent (older records)', () => {
      // 【補足】古い記録で responseParts が無い場合は、message.parts の functionResponse から取り出す。
      const items = buildWithToolResult({
        toolCallResult: {
          callId: 'call-1',
          resultDisplay: 'Found 2 matches',
          status: 'success',
        },
        message: {
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'replace',
                response: { output: 'match line 1\nmatch line 2' },
              },
            },
          ],
        },
      });
      const tool = firstTool(items);
      expect(tool?.detailedDisplay).toBe('match line 1\nmatch line 2');
    });

    it('leaves detailedDisplay undefined when neither source carries output', () => {
      const items = buildWithToolResult({
        toolCallResult: {
          callId: 'call-1',
          resultDisplay: 'ok',
          status: 'success',
        },
      });
      const tool = firstTool(items);
      expect(tool?.detailedDisplay).toBeUndefined();
    });

    it('preserves a recorded cancellation and never exposes raw read output as detailed success', () => {
      // 【補足】キャンセルされた実行は Canceled のまま復元し、生の読み取り結果を詳細表示に出さない。
      const items = buildWithToolResult({
        toolCallResult: {
          callId: 'call-1',
          status: 'cancelled',
          resultDisplay: 'Cancelled',
          responseParts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'RAW_CANCELLED_READ_MUST_NOT_SURFACE' },
              },
            },
          ],
        },
      });
      const tool = firstTool(items);
      expect(tool?.status).toBe(ToolCallStatus.Canceled);
      expect(tool?.resultDisplay).toBe('Cancelled');
      expect(tool?.detailedDisplay).toBeUndefined();
    });

    it('keeps a legacy recorded result without status successful', () => {
      // 【補足】status の無い旧形式の結果は成功扱いとし、詳細表示も作る。
      const items = buildWithToolResult({
        toolCallResult: {
          callId: 'call-1',
          resultDisplay: 'Legacy read',
          responseParts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'LEGACY_RECORDED_READ' },
              },
            },
          ],
        },
      });
      const tool = firstTool(items);
      expect(tool?.status).toBe(ToolCallStatus.Success);
      expect(tool?.resultDisplay).toBe('Legacy read');
      expect(tool?.detailedDisplay).toBe('LEGACY_RECORDED_READ');
    });

    it('does NOT populate detailedDisplay for errored tools (matches live path)', () => {
      // 【補足】エラーになったツールは、ライブ時と同様に詳細表示を作らない（生のエラー出力を出さない）。
      const items = buildWithToolResult({
        toolCallResult: {
          callId: 'call-1',
          resultDisplay: 'Tool failed',
          status: 'error',
          responseParts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'replace',
                response: { output: 'raw error output that must not surface' },
              },
            },
          ],
        },
      });
      const tool = firstTool(items);
      expect(tool?.status).toBe(ToolCallStatus.Error);
      expect(tool?.detailedDisplay).toBeUndefined();
    });

    it('does NOT populate detailedDisplay for non-collapsible tools (matches live gate)', () => {
      // An edit/write/command/agent tool is never read via `usingDetailedDisplay`,
      // so the resume path must skip the extraction just like the live path.
      // 日本語
      // edit/write/command/agent 系のツールは `usingDetailedDisplay` で読まれることがないので、
      // 再開時の経路でもライブ時と同様に抽出を省かなければならない。
      const editTool = {
        name: 'replace',
        displayName: 'Edit',
        description: 'Edit a file',
        build: vi.fn().mockReturnValue({ getDescription: () => 'edit' }),
      } as unknown as AnyDeclarativeTool;
      const conversation = {
        messages: [
          {
            type: 'assistant',
            message: {
              parts: [
                {
                  functionCall: { id: 'call-1', name: 'replace', args: {} },
                } as unknown as Part,
              ],
            },
          },
          {
            type: 'tool_result',
            toolCallResult: {
              callId: 'call-1',
              resultDisplay: 'Edited 1 file',
              status: 'success',
              responseParts: [
                {
                  functionResponse: {
                    id: 'call-1',
                    name: 'replace',
                    response: {
                      output: 'large edit output not needed in Ctrl+O',
                    },
                  },
                },
              ],
            },
          },
        ],
      } as unknown as ConversationRecord;
      const items = buildResumedHistoryItems(
        { conversation } as ResumedSessionData,
        makeConfig({ replace: editTool }),
        10,
      );
      const tool = firstTool(items);
      expect(tool?.status).toBe(ToolCallStatus.Success);
      expect(tool?.detailedDisplay).toBeUndefined();
    });
  });
});

describe('applyCollapsePolicyAndSummary', () => {
  // 【補足】再開時に古い履歴を折りたたむポリシーのテスト。collapsePreviewCount の意味:
  // 省略/0 = 全部折りたたむ、N > 0 = 直近 N ユーザーターン分だけ表示、-1 = 折りたたまない。
  // 折りたたんだ項目には display.suppressOnRestore が付き、末尾に「N messages hidden」の要約項目が追加される。
  // expectSuppressed / expectVisible は各項目が隠れているか表示されているかを判定するヘルパー。
  const makeItems = (): HistoryItem[] =>
    [
      { id: 1, type: MessageType.USER, text: 'first' },
      { id: 2, type: MessageType.GEMINI, text: 'first response' },
      { id: 3, type: MessageType.USER, text: 'second' },
      { id: 4, type: MessageType.GEMINI, text: 'second response' },
      { id: 5, type: MessageType.USER, text: 'third' },
      { id: 6, type: MessageType.GEMINI, text: 'third response' },
    ] as HistoryItem[];

  const expectSuppressed = (item: HistoryItem) => {
    expect(item.display).toEqual(
      expect.objectContaining({ suppressOnRestore: true }),
    );
  };

  const expectVisible = (item: HistoryItem) => {
    expect(item.display?.suppressOnRestore).toBeUndefined();
  };

  it('suppresses all items and shows the full summary count by default', () => {
    const result = applyCollapsePolicyAndSummary(makeItems(), true);

    expect(result).toHaveLength(7);
    result.slice(0, 6).forEach(expectSuppressed);
    expect(result[6]).toEqual(
      expect.objectContaining({
        id: 7,
        type: MessageType.INFO,
        text: expect.stringContaining('6 messages hidden'),
        display: { kind: 'collapse-summary' },
      }),
    );
  });

  it('keeps the most recent N user turns visible and summarizes only hidden items', () => {
    // 【補足】N=2 なら 'second' 以降を表示し、それより前の 2 項目だけを隠して要約に数える。
    const result = applyCollapsePolicyAndSummary(makeItems(), true, 2);

    expect(result).toHaveLength(7);
    result.slice(0, 2).forEach(expectSuppressed);
    result.slice(2, 6).forEach(expectVisible);
    expect(result[6]).toEqual(
      expect.objectContaining({
        id: 7,
        type: MessageType.INFO,
        text: expect.stringContaining('2 messages hidden'),
        display: { kind: 'collapse-summary' },
      }),
    );
  });

  it('shows all items without a summary when preview count covers all user turns', () => {
    const rawItems = makeItems();
    const result = applyCollapsePolicyAndSummary(rawItems, true, 3);

    expect(result).toEqual(rawItems);
    expect(
      result.some((item) => item.display?.kind === 'collapse-summary'),
    ).toBe(false);
    result.forEach(expectVisible);
  });

  it('shows all items without a summary when preview count is -1', () => {
    // 【補足】toBe（参照の同一性）で、配列をコピーせずそのまま返すことまで確認している。
    const rawItems = makeItems();
    const result = applyCollapsePolicyAndSummary(rawItems, true, -1);

    expect(result).toBe(rawItems);
  });

  it('returns raw items unchanged when collapseOnResume is false', () => {
    const rawItems = makeItems();
    const result = applyCollapsePolicyAndSummary(rawItems, false, 1);

    expect(result).toBe(rawItems);
  });

  it('returns empty history without a summary', () => {
    expect(applyCollapsePolicyAndSummary([], true)).toEqual([]);
  });

  it('does not count sentToModel-false items as user turns for the collapse boundary', () => {
    const items = [
      { id: 1, type: MessageType.USER, text: 'first' },
      { id: 2, type: MessageType.GEMINI, text: 'first response' },
      { id: 3, type: MessageType.USER, text: 'second' },
      { id: 4, type: MessageType.GEMINI, text: 'second response' },
      { id: 5, type: MessageType.USER, text: 'third' },
      { id: 6, type: MessageType.GEMINI, text: 'third response' },
      {
        id: 7,
        type: MessageType.USER,
        text: 'steer',
        sentToModel: false,
      },
    ] as HistoryItem[];

    const result = applyCollapsePolicyAndSummary(items, true, 2);

    // The steer item must not shift the boundary: the 2 most recent real
    // user turns are 'third' (index 4) and 'second' (index 2), so only
    // items 0-1 are suppressed.
    // 日本語
    // steer（割り込み）項目で境界がずれてはならない。直近 2 つの本物のユーザーターンは
    // 'third'（index 4）と 'second'（index 2）なので、隠すのは項目 0〜1 だけ。
    expect(result).toHaveLength(8);
    expectSuppressed(result[0]);
    expectSuppressed(result[1]);
    result.slice(2, 7).forEach(expectVisible);
    expect(result[7]).toEqual(
      expect.objectContaining({
        type: MessageType.INFO,
        text: expect.stringContaining('2 messages hidden'),
        display: { kind: 'collapse-summary' },
      }),
    );
  });
});

describe('stripSuppressOnRestore', () => {
  // 【補足】巻き戻し（rewind）等で折りたたみを解除する際に、display から suppressOnRestore だけを
  // 取り除くユーティリティのテスト。変更不要なら同じオブジェクトを返し、他の表示属性は保持する。
  it('returns item unchanged when display is undefined', () => {
    const item = { id: 1, type: 'user', text: 'hello' } as HistoryItem;
    expect(stripSuppressOnRestore(item)).toBe(item);
  });

  it('returns item unchanged when suppressOnRestore is absent', () => {
    const item = {
      id: 1,
      type: 'user',
      text: 'hello',
      display: {},
    } as HistoryItem;
    const result = stripSuppressOnRestore(item);
    expect(result).toEqual({
      id: 1,
      type: 'user',
      text: 'hello',
      display: {},
    });
  });

  it('strips suppressOnRestore while preserving other display properties', () => {
    const item = {
      id: 1,
      type: 'user',
      text: 'hello',
      display: { suppressOnRestore: true, kind: 'collapse-summary' },
    } as HistoryItem;
    const result = stripSuppressOnRestore(item);
    expect(result).toEqual({
      id: 1,
      type: 'user',
      text: 'hello',
      display: { kind: 'collapse-summary' },
    });
  });

  it('sets display to undefined when suppressOnRestore was the only property', () => {
    const item = {
      id: 1,
      type: 'user',
      text: 'hello',
      display: { suppressOnRestore: true },
    } as HistoryItem;
    const result = stripSuppressOnRestore(item);
    expect(result).toEqual({
      id: 1,
      type: 'user',
      text: 'hello',
      display: undefined,
    });
  });
});

describe('expandCollapsedHistory', () => {
  // 【補足】折りたたまれた履歴を展開するテスト。要約項目（collapse-summary）を取り除き、
  // 残りから suppressOnRestore を外す。session-rewind.ts の巻き戻しや expand-now コマンドで使われる。
  it('returns empty array for empty input', () => {
    expect(expandCollapsedHistory([])).toEqual([]);
  });

  it('filters out collapse-summary items and strips suppressOnRestore', () => {
    const items = [
      {
        id: 1,
        type: 'user',
        text: 'hello',
        display: { suppressOnRestore: true },
      },
      {
        id: 2,
        type: 'gemini',
        text: 'hi',
        display: { suppressOnRestore: true },
      },
      {
        id: 3,
        type: 'info',
        text: 'Summary',
        display: { kind: 'collapse-summary' },
      },
    ] as HistoryItem[];
    const result = expandCollapsedHistory(items);
    expect(result).toEqual([
      { id: 1, type: 'user', text: 'hello', display: undefined },
      { id: 2, type: 'gemini', text: 'hi', display: undefined },
    ]);
  });

  it('preserves items without suppressOnRestore', () => {
    const items = [
      { id: 1, type: 'user', text: 'hello' },
      {
        id: 2,
        type: 'gemini',
        text: 'hi',
        display: { suppressOnRestore: true },
      },
    ] as HistoryItem[];
    const result = expandCollapsedHistory(items);
    expect(result).toEqual([
      { id: 1, type: 'user', text: 'hello' },
      { id: 2, type: 'gemini', text: 'hi', display: undefined },
    ]);
  });

  it('handles items with both suppressOnRestore and kind', () => {
    const items = [
      {
        id: 1,
        type: 'user',
        text: 'hello',
        display: { suppressOnRestore: true, kind: 'collapse-summary' },
      },
    ] as HistoryItem[];
    const result = expandCollapsedHistory(items);
    expect(result).toEqual([]);
  });

  describe('report_findings replacement semantics', () => {
    // 【補足】report_findings（レビュー指摘の一覧を報告するツール）は、後の報告が前の報告を置き換える
    // 意味を持つ。再開時もライブ時と同じく最新の一覧だけを表示し、古い一覧は置換済みの案内文に差し替える。
    const reportFindingsTool = {
      name: 'report_findings',
      displayName: 'ReportFindings',
      description: 'Report findings',
      build: vi
        .fn()
        .mockReturnValue({ getDescription: () => 'Report 1 finding' }),
    } as unknown as AnyDeclarativeTool;

    const findingsDisplay = (outcome?: 'fixed') => ({
      type: 'findings_list',
      level: 'high',
      findings: [
        {
          id: 'R1-1',
          severity: 'Critical',
          confidence: 'high',
          file: 'src/foo.ts',
          line: 42,
          summary: 'wrong return value',
          shortSummary: 'wrong return',
          failureScenario: 'first call returns undefined',
          ...(outcome ? { outcome } : {}),
        },
      ],
    });

    it('keeps only the latest delivered findings list in the restored transcript', () => {
      // An initial report, fix work, then the outcome re-report: two distinct
      // tool records. The restored transcript must render ONLY the latest
      // list — the initial report collapses to the replacement marker.
      // 日本語
      // 最初の報告、修正作業、結果を反映した再報告という、2 つの別々のツール記録がある。
      // 復元した会話には最新の一覧だけを表示し、最初の報告は置換済みマーカーにまとめる。
      const reportCall = (callId: string) => ({
        type: 'assistant',
        message: {
          parts: [
            {
              functionCall: { id: callId, name: 'report_findings', args: {} },
            } as unknown as Part,
          ],
        },
      });
      const reportResult = (callId: string, resultDisplay: unknown) => ({
        type: 'tool_result',
        toolCallResult: { callId, resultDisplay, status: 'success' },
      });
      const conversation = {
        messages: [
          reportCall('call-report-1'),
          reportResult('call-report-1', findingsDisplay()),
          {
            type: 'assistant',
            message: { parts: [{ text: 'applying fixes' }] },
          },
          reportCall('call-report-2'),
          reportResult('call-report-2', findingsDisplay('fixed')),
        ],
      } as unknown as ConversationRecord;

      const items = buildResumedHistoryItems(
        { conversation } as ResumedSessionData,
        makeConfig({ report_findings: reportFindingsTool }),
        500,
      );

      type ToolGroupItem = Extract<HistoryItem, { type: 'tool_group' }>;
      const toolGroups = items.filter(
        (i): i is ToolGroupItem => i.type === 'tool_group',
      );
      expect(toolGroups).toHaveLength(2);

      const everyTool = toolGroups.flatMap((group) => group.tools);
      const deliveredLists = everyTool.filter(
        (
          tool,
        ): tool is typeof tool & { resultDisplay: FindingsResultDisplay } =>
          typeof tool.resultDisplay === 'object' &&
          (tool.resultDisplay as FindingsResultDisplay | undefined)?.type ===
            'findings_list',
      );
      expect(deliveredLists).toHaveLength(1);
      expect(deliveredLists[0].resultDisplay.findings[0].outcome).toBe('fixed');
      expect(toolGroups[0].tools[0].resultDisplay).toBe(
        SUPERSEDED_FINDINGS_MESSAGE,
      );
    });
  });
});

describe('resumed identity survives a synthetic display string', () => {
  // The fixture makes identity and positional alignment disagree after a
  // media-only turn, using the real UI and API resume builders.
  // 日本語
  // このフィクスチャでは、メディアだけのターンの後で「ID による対応」と「位置による対応」が
  // 食い違うようにしてあり、本物の UI 用・API 用の再開ビルダーを使って検証する。
  // 【補足】巻き戻し（rewind）では UI の項目から API 履歴の切り詰め位置を computeApiTruncationIndex で求める。
  // 表示用の合成文字列（添付プレースホルダー等）があっても、promptId による対応付けで正しい位置になることを確認する。
  const PLACEHOLDER = '[Old inline media cleared: image/png]';

  const rec = (over: Record<string, unknown>) =>
    ({
      sessionId: 's',
      timestamp: new Date().toISOString(),
      version: '1',
      ...over,
    }) as unknown as ChatRecord;

  const model = (text: string) =>
    rec({ type: 'assistant', message: { role: 'model', parts: [{ text }] } });

  // 【補足】記録から UI 履歴と API 履歴をそれぞれ再構築し、最後のユーザーターンに巻き戻す場合の
  // API 履歴の切り詰め位置を返すヘルパー。
  function truncationIndexForLastUserTurn(messages: ChatRecord[]): number {
    const sessionData = {
      conversation: { messages },
    } as unknown as ResumedSessionData;
    const ui = buildResumedHistoryItems(sessionData, null, 1_000);
    const api = buildApiHistoryFromConversation(
      sessionData.conversation as never,
    );
    const userItems = ui.filter((item) => item.type === 'user');
    return computeApiTruncationIndex(
      ui,
      userItems[userItems.length - 1]!.id,
      api,
    );
  }

  const leadingTurns = (): ChatRecord[] => [
    rec({
      type: 'user',
      promptId: 's########0',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }),
    model('r0'),
    rec({
      type: 'user',
      promptId: 's########1',
      message: { role: 'user', parts: [{ text: PLACEHOLDER }] },
    }),
    model('r1'),
  ];

  it('resolves it identically when the record carries attachments', () => {
    // Identity is independent of the synthetic attachment display text.
    // ID による対応付けは、添付用に合成された表示テキストに左右されない。
    expect(
      truncationIndexForLastUserTurn([
        ...leadingTurns(),
        rec({
          type: 'user',
          promptId: 's########2',
          message: { role: 'user', parts: [{ text: 'run the tests' }] },
          systemPayload: { attachmentReferences: [{ id: 'a1' }] },
        }),
        model('r2'),
      ]),
    ).toBe(4);
  });

  it('lands an identified target past a goal_runtime record that inflates the walk', () => {
    // goal_runtime has API content but no UI item, shifting positional order.
    // goal_runtime は API 側には内容があるが UI 項目は無いので、位置の対応がずれる。
    expect(
      truncationIndexForLastUserTurn([
        rec({
          type: 'user',
          promptId: 's########0',
          message: { role: 'user', parts: [{ text: 'first prompt' }] },
        }),
        model('r0'),
        rec({
          type: 'user',
          subtype: 'goal_runtime',
          message: { role: 'user', parts: [{ text: 'goal tick' }] },
        }),
        model('rX'),
        rec({
          type: 'user',
          message: { role: 'user', parts: [{ text: 'second prompt' }] },
          systemPayload: { attachmentReferences: [{ id: 'a1' }] },
        }),
        model('r1'),
        rec({
          type: 'user',
          promptId: 's########2',
          message: { role: 'user', parts: [{ text: 'target prompt' }] },
        }),
        model('r2'),
      ]),
    ).toBe(6);
  });

  it('still resolves a placeholder-texted turn that follows an attachment-only turn', () => {
    // Attachment-only and placeholder turns are counted differently by the
    // legacy positional mapper.
    // 日本語
    // 添付のみのターンとプレースホルダー文字列のターンは、旧来の位置ベースの対応付けでは数え方が異なる。
    expect(
      truncationIndexForLastUserTurn([
        leadingTurns()[0]!,
        model('r0'),
        rec({
          type: 'user',
          promptId: 's########1',
          message: {
            role: 'user',
            parts: [
              {
                inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' },
              } as unknown as Part,
            ],
          },
          systemPayload: { attachmentReferences: [{ id: 'a1' }] },
        }),
        model('r1'),
        rec({
          type: 'user',
          promptId: 's########2',
          message: { role: 'user', parts: [{ text: PLACEHOLDER }] },
        }),
        model('r2'),
      ]),
    ).toBe(4);
  });

  it('resolves an attachment-only target by identity', () => {
    // 【補足】添付のみのターン自体を巻き戻し先に選んだ場合も、ID で正しい位置（2）になる。
    const messages = [
      leadingTurns()[0]!,
      model('r0'),
      rec({
        type: 'user',
        promptId: 's########1',
        message: {
          role: 'user',
          parts: [
            {
              inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' },
            } as unknown as Part,
          ],
        },
        systemPayload: { attachmentReferences: [{ id: 'a1' }] },
      }),
      model('r1'),
      rec({
        type: 'user',
        promptId: 's########2',
        message: { role: 'user', parts: [{ text: 'run the tests' }] },
      }),
      model('r2'),
    ];
    const sessionData = {
      conversation: { messages },
    } as unknown as ResumedSessionData;
    const ui = buildResumedHistoryItems(sessionData, null, 1_000);
    const api = buildApiHistoryFromConversation(
      sessionData.conversation as never,
    );
    const attachmentItem = ui.find(
      (item) =>
        item.type === 'user' && item.text === '[User message with attachments]',
    )!;
    expect(computeApiTruncationIndex(ui, attachmentItem.id, api)).toBe(2);
  });
});

describe('resumed promptId attachment', () => {
  // 【補足】再開した UI のユーザー項目に、記録された promptId が付与されるかを検証する。
  const rec = (over: Record<string, unknown>) =>
    ({
      sessionId: 's',
      timestamp: new Date().toISOString(),
      version: '1',
      ...over,
    }) as unknown as ChatRecord;

  it('rewinds a legacy placeholder prompt through its source record', () => {
    // 【補足】promptId の無い旧形式の記録でも、プレースホルダー文字列のターンを元の記録経由で
    // 正しく巻き戻せる（切り詰め位置 2 で 'hello' と応答だけが残る）。
    const messages: ChatRecord[] = [
      'hello',
      'response hello',
      '[Old inline media cleared: image/png]',
      'response colliding',
      'world',
      'response world',
    ].map((text, index) => ({
      uuid: `legacy-${index}`,
      parentUuid: index === 0 ? null : `legacy-${index - 1}`,
      sessionId: 's',
      timestamp: '2026-10-09T00:00:00.000Z',
      cwd: '/workspace',
      version: '0.10.5',
      type: index % 2 === 0 ? 'user' : 'assistant',
      message: {
        role: index % 2 === 0 ? 'user' : 'model',
        parts: [{ text }],
      },
    }));
    const sessionData = {
      conversation: { messages },
    } as unknown as ResumedSessionData;
    const ui = buildResumedHistoryItems(sessionData, null, 0);
    const api = buildApiHistoryFromConversation(sessionData.conversation);
    const target = ui.find((item) => item.type === 'user' && item.id === 3)!;

    expect(target).toMatchObject({
      text: '[Old inline media cleared: image/png]',
    });
    expect('promptId' in target).toBe(false);
    const cut = computeApiTruncationIndex(ui, target.id, api);
    expect(cut).toBe(2);
    expect(api.slice(0, cut).map((entry) => entry.parts?.[0]?.text)).toEqual([
      'hello',
      'response hello',
    ]);
  });

  it('attaches recorded prompt identities to resumed user items', () => {
    const sessionData = {
      conversation: {
        messages: [
          rec({
            type: 'user',
            promptId: 's########0',
            message: { role: 'user', parts: [{ text: 'first prompt' }] },
          }),
          rec({
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'r0' }] },
          }),
          rec({
            type: 'user',
            promptId: 's########0',
            message: { role: 'user', parts: [{ text: 'second prompt' }] },
          }),
          rec({
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'r1' }] },
          }),
          rec({
            type: 'user',
            promptId: 's########2',
            message: { role: 'user', parts: [{ text: 'third prompt' }] },
          }),
          rec({
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'r2' }] },
          }),
        ],
      },
    } as unknown as ResumedSessionData;
    const ui = buildResumedHistoryItems(sessionData, null, 1_000);
    const userItems = ui.filter(
      (item): item is HistoryItem & { promptId?: string } =>
        item.type === 'user',
    );
    expect(userItems).toHaveLength(3);
    // Duplicates are carried through verbatim rather than deduplicated:
    // refusing an ambiguous id is the resolver's job (historyMapping), not
    // the builder's.
    // 日本語
    // 重複した ID も重複除去せずそのまま渡す。曖昧な ID を拒否するのは
    // ビルダーではなく解決側（historyMapping）の役目。
    expect(userItems.map((item) => item.promptId)).toEqual([
      's########0',
      's########0',
      's########2',
    ]);
  });
});

describe('computeResumedPromptCountSeed', () => {
  // 【補足】再開後に新しく振る promptId（`<sessionId>########<番号>`）の連番の初期値を計算する関数のテスト。
  // 既存の番号と衝突しないことが目的。
  it('keeps seeding from zero when history is empty', () => {
    expect(computeResumedPromptCountSeed([], 's')).toBe(0);
  });

  // 【補足】ユーザーターンが残っていなくても、ファイル履歴スナップショットに残る promptId の番号
  // （0 または 12）を再利用しないよう、番号 + 1 から始めることを検証する。
  // 別セッションの ID、数値でない ID、巨大すぎる数値（安全な整数範囲外）は無視される。
  it.each([0, 12])(
    'does not reuse retained snapshot turn %i without surviving user turns',
    (turn) => {
      const snapshotRecord: ChatRecord = {
        uuid: 'retained-snapshots',
        parentUuid: null,
        sessionId: 's',
        timestamp: '2026-10-08T00:00:00.000Z',
        cwd: '/workspace',
        version: '0.25.0',
        type: 'system',
        subtype: 'file_history_snapshot',
        systemPayload: {
          snapshots: [
            `s########${turn}`,
            'other-session########99',
            's########invalid',
            `s########${'9'.repeat(400)}`,
            's########9007199254740992',
            `s########${Number.MAX_SAFE_INTEGER}`,
          ].map((promptId) => ({
            promptId,
            timestamp: '2026-10-08T00:00:00.000Z',
            trackedFileBackups: {},
          })),
        },
      };

      expect(computeResumedPromptCountSeed([snapshotRecord], 's')).toBe(
        turn + 1,
      );
    },
  );
});

describe('computeResumedUserTurnCount', () => {
  // 【補足】画面に表示する「Prompts」統計のための、再開時のユーザーターン数を数える関数のテスト。
  // ライブ実行時のカウンタと同じ基準（本物のユーザー入力・Cron・Teammate のみ）で数える必要がある。
  // userRecord は subtype や teammateTurn を指定して type: 'user' の記録を作るヘルパー。
  const userRecord = (subtype?: string, teammateTurn?: boolean): ChatRecord =>
    ({
      uuid: `u-${subtype ?? 'plain'}`,
      parentUuid: null,
      sessionId: 's',
      timestamp: '2026-11-18T00:00:00.000Z',
      cwd: '/workspace',
      version: '0.27.4',
      type: 'user',
      ...(subtype ? { subtype } : {}),
      ...(teammateTurn ? { teammateTurn: true } : {}),
      message: { role: 'user', content: 'hi' },
    }) as unknown as ChatRecord;

  it('counts only genuine user turns, not mid-turn or realtime messages', () => {
    // 【補足】割り込みメッセージ（mid_turn_user_message）やリアルタイムメッセージは数えない。
    expect(computeResumedUserTurnCount([])).toBe(0);
    expect(
      computeResumedUserTurnCount([
        userRecord(),
        userRecord('mid_turn_user_message'),
        userRecord(),
        userRecord('realtime_message'),
        userRecord(),
      ]),
    ).toBe(3);
  });

  it('excludes background and agent records that are type:user but not user prompts (R15-1)', () => {
    // One plain user prompt plus one background notification record: the
    // visible statistic counts 1, not 2 — the live counter never advances for
    // a notification. goal_runtime and the session multi-agent records are
    // likewise type:user but never a real user prompt.
    // 日本語
    // 通常のユーザープロンプト 1 件とバックグラウンド通知の記録 1 件: 画面の統計は 2 ではなく 1。
    // ライブのカウンタは通知では進まないため。goal_runtime やセッションのマルチエージェント関連の
    // 記録も同様に type:user だが、本当のユーザープロンプトではない。
    expect(
      computeResumedUserTurnCount([userRecord(), userRecord('notification')]),
    ).toBe(1);
    // cron stays counted: the live counter advances for Cron sends.
    // cron は数えたまま。ライブのカウンタも Cron の送信では進むため。
    expect(
      computeResumedUserTurnCount([
        userRecord(),
        userRecord('notification'),
        userRecord('goal_runtime'),
        userRecord('agent_mention'),
        userRecord('agent_message'),
        userRecord('cron'),
      ]),
    ).toBe(2);
  });

  it('counts a Teammate turn recorded as a notification, but not a cold notification (R17-1)', () => {
    // A Teammate turn records as subtype:'notification' with teammateTurn:true
    // and the live counter advances for it, so the resume seed counts it. A
    // cold background notification (no teammateTurn) stays excluded.
    // 日本語
    // Teammate のターンは subtype:'notification' かつ teammateTurn:true で記録され、ライブのカウンタも
    // 進むので、再開時の初期値でも数える。コールドなバックグラウンド通知（teammateTurn なし）は除外のまま。
    expect(
      computeResumedUserTurnCount([
        userRecord(),
        userRecord('notification', true),
        userRecord('notification'),
      ]),
    ).toBe(2);
    // Without the teammateTurn marker the same notification record is excluded
    // (this is the assertion that fails if the marker is dropped).
    // 日本語
    // teammateTurn マーカーが無ければ、同じ通知記録は除外される
    // （マーカーが落ちた場合に失敗するのはこのアサーション）。
    expect(
      computeResumedUserTurnCount([userRecord(), userRecord('notification')]),
    ).toBe(1);
  });

  it('stays below the mint seed when background mints claimed higher ids (S1)', () => {
    // Three user turns plus a background notification that claimed id 9: the
    // mint seed is 10 (highest claim + 1) while the visible-statistic seed
    // stays at the user-turn count (3), since the notification is not a user
    // turn. The fixture actually constructs the higher claim the name describes.
    // 日本語
    // 3 つのユーザーターンと、ID 9 を確保したバックグラウンド通知。採番用の初期値は 10（最大の確保 ID + 1）
    // だが、画面統計の初期値は通知がユーザーターンではないためユーザーターン数（3）のままになる。
    // このフィクスチャは、テスト名どおりの「より大きな ID の確保」を実際に作っている。
    const records = [
      { ...userRecord(), promptId: 's########0' },
      { ...userRecord(), promptId: 's########1' },
      { ...userRecord(), promptId: 's########2' },
      { ...userRecord('notification'), promptId: 's########9' },
    ];
    expect(computeResumedUserTurnCount(records)).toBe(3);
    expect(computeResumedPromptCountSeed(records, 's')).toBe(10);
  });
});
