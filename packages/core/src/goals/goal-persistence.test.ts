/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: packages/core/src/goals/goal-persistence.ts のゴール復元処理の単体テスト。
// セッション再開時に、トランスクリプト（会話記録）中の goal_state レコード（v2 形式）を新しい方から探し、
// 最新の有効なスナップショットからゴールを復元する。主な呼び出し元: goal-runtime.ts（ランタイムの復元）、
// services/sessionService.ts、services/session-transcript-reader.ts（selectGoalRecoveryFromRecords）。
// 検証の観点: 壊れた/未知バージョン/system 以外のレコードの扱い、旧形式カード（goal_status）からは
// 何も復元しないこと、新しいレコードを読み飛ばして古い状態に戻る（巻き戻り）場合の警告ログ。

// 【補足】debugLogger をモックし、タグ 'GOAL_PERSISTENCE' の logger.warn に渡された最初の引数を warnings 配列に記録する。
// 本物の logger も呼ぶ（importOriginal で取得した実装に委譲）ので挙動は変えず、警告内容だけを観測できる。
// vi.mock は巻き上げられるため、そこから使う warnings 配列も vi.hoisted() で先に作っている。
const warnings = vi.hoisted(() => [] as string[]);
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...original,
    createDebugLogger: (tag?: string) => {
      const logger = original.createDebugLogger(tag);
      return {
        ...logger,
        warn: (...args: unknown[]) => {
          if (tag === 'GOAL_PERSISTENCE') warnings.push(String(args[0]));
          logger.warn(...args);
        },
      };
    },
  };
});
import type { GoalStateRecordPayloadV2 } from './goal-protocol.js';
import type { GoalRecoveryRecord } from './goal-persistence.js';
import {
  isGoalRecoveryCandidate,
  normalizeGoalRecoveryRecord,
  recoverGoalFromRecords,
  selectGoalRecoveryFromRecords,
} from './goal-persistence.js';

// 【補足】基準となる「有効で active なゴール」の goal_state ペイロード。各テストはこれを基に派生させる。
const ACTIVE_PAYLOAD: GoalStateRecordPayloadV2 = {
  v: 2,
  cause: 'create',
  snapshot: {
    v: 2,
    activity: 'idle',
    goal: {
      goalId: 'goal-1',
      revision: 1,
      objective: 'ship it',
      status: 'active',
      evidenceCursor: { recordId: 'state-1' },
      turnCount: 3,
      activeTimeMs: 1500,
      tokensUsed: 0,
      createdAt: 100,
      updatedAt: 200,
    },
  },
};

// 【補足】トランスクリプトの 1 レコードを作るヘルパー。既定は type: 'system' で、overrides で subtype や payload を上書きする。
// `Partial<T>` は T の全プロパティを省略可能にした型（Java にはない TypeScript のユーティリティ型）。
function record(
  uuid: string,
  overrides: Partial<GoalRecoveryRecord> = {},
): GoalRecoveryRecord {
  return {
    uuid,
    type: 'system',
    ...overrides,
  };
}

describe('recoverGoalFromRecords', () => {
  // 【補足】有効な goal_state が複数あれば、配列の後ろ（＝より新しい）レコード（paused 化したもの）が採用されること。
  it('returns the newest valid v2 lifecycle snapshot', () => {
    const newer = {
      ...ACTIVE_PAYLOAD,
      cause: 'pause' as const,
      snapshot: {
        ...ACTIVE_PAYLOAD.snapshot,
        goal: { ...ACTIVE_PAYLOAD.snapshot.goal!, status: 'paused' as const },
      },
    };

    expect(
      recoverGoalFromRecords([
        record('state-1', {
          subtype: 'goal_state',
          systemPayload: ACTIVE_PAYLOAD,
        }),
        record('state-2', {
          subtype: 'goal_state',
          systemPayload: newer,
        }),
      ]),
    ).toEqual({ kind: 'v2', payload: newer });
  });

  // 【補足】最新レコードが不正（未知のバージョン v: 3）や system 以外（type: 'user'）の場合はそれを読み飛ばし、
  // 1 つ前の有効なレコードから復元すること。`it.each<{...}>` はテストケースの型をジェネリクスで明示している。
  it.each<{
    label: string;
    overrides: Partial<GoalRecoveryRecord>;
  }>([
    {
      label: 'malformed',
      overrides: {
        systemPayload: {
          v: 3,
          snapshot: ACTIVE_PAYLOAD.snapshot,
        } as unknown as GoalStateRecordPayloadV2,
      },
    },
    {
      label: 'non-system',
      overrides: {
        type: 'user',
        systemPayload: ACTIVE_PAYLOAD,
      },
    },
  ])(
    'uses the newest valid lifecycle record when a newer record is $label',
    ({ overrides }) => {
      expect(
        recoverGoalFromRecords([
          record('state-1', {
            subtype: 'goal_state',
            systemPayload: ACTIVE_PAYLOAD,
          }),
          record('state-2', {
            subtype: 'goal_state',
            ...overrides,
          }),
        ]),
      ).toEqual({ kind: 'v2', payload: ACTIVE_PAYLOAD });
    },
  );

  // 【補足】isGoalRecoveryCandidate（復元候補か）と normalizeGoalRecoveryRecord（復元に必要な部分だけ取り出す）が、
  // goal_state レコードだけを対象にし、旧形式の `/goal` スラッシュコマンド結果（goal_status カード）は対象外とすること。
  it('treats only goal_state records as recovery candidates', () => {
    // A restore projection reads candidates and carries their normalized
    // slice; a legacy goal_status card is neither, so it is never read or
    // carried for recovery.
    //
    // 日本語
    // 復元用の変換は候補のレコードを読み取り、その正規化した部分を引き継ぎます。
    // 旧形式の goal_status カードはどちらにも該当しないため、
    // 復元のために読み取ったり持ち越したりしません。
    const legacyCard = record('legacy', {
      subtype: 'slash_command',
      systemPayload: {
        phase: 'result',
        rawCommand: '/goal ship it',
        outputHistoryItems: [
          { type: 'goal_status', kind: 'set', condition: 'ship it' },
        ],
      },
    });
    const stateRecord = record('state', {
      subtype: 'goal_state',
      systemPayload: ACTIVE_PAYLOAD,
    });

    expect(isGoalRecoveryCandidate(legacyCard)).toBe(false);
    expect(normalizeGoalRecoveryRecord(legacyCard)).toBeUndefined();
    expect(isGoalRecoveryCandidate(stateRecord)).toBe(true);
    expect(normalizeGoalRecoveryRecord(stateRecord)).toEqual({
      uuid: 'state',
      type: 'system',
      subtype: 'goal_state',
      systemPayload: ACTIVE_PAYLOAD,
    });
  });

  // 【補足】新しい 2 件が壊れていて 3 件目（最古）から復元した場合、読み飛ばしたレコードの件数と UUID（新しい順）、
  // 復元元の UUID が警告ログに出ること。selectGoalRecoveryFromRecords は復元結果に加えて復元元 sourceUuid も返す。
  it('says in the debug log which newer records it walked past', () => {
    const malformed = {
      v: 3,
      snapshot: ACTIVE_PAYLOAD.snapshot,
    } as unknown as GoalStateRecordPayloadV2;
    warnings.length = 0;

    const selection = selectGoalRecoveryFromRecords([
      record('state-1', {
        subtype: 'goal_state',
        systemPayload: ACTIVE_PAYLOAD,
      }),
      record('state-2', { subtype: 'goal_state', systemPayload: malformed }),
      record('state-3', { subtype: 'goal_state', systemPayload: malformed }),
    ]);

    // The Goal still restores, from an older transition than the newest on
    // the transcript: that is a silent rewind unless something names it.
    //
    // 日本語
    // ゴールはトランスクリプトの最新より古い遷移から復元されます。
    // これを明示する情報がなければ、気付かないうちに以前の状態へ戻ります。
    expect(selection).toEqual({
      recovery: { kind: 'v2', payload: ACTIVE_PAYLOAD },
      sourceUuid: 'state-1',
    });
    expect(warnings).toEqual([
      expect.stringContaining(
        'skipped 2 newer goal_state record(s) that did not parse (state-3, state-2) and restored from state-1',
      ),
    ]);
  });

  // 【補足】以下 2 つは警告を出さないケース: 最新レコードがそのまま読めた場合と、どれも読めなかった場合
  // （後者は巻き戻りではなく復元失敗＝'unsupported' で、報告されるのは最新レコードの UUID）。
  it('stays quiet when the newest record parses', () => {
    warnings.length = 0;
    const selection = selectGoalRecoveryFromRecords([
      record('state-1', {
        subtype: 'goal_state',
        systemPayload: ACTIVE_PAYLOAD,
      }),
    ]);
    expect(selection).toEqual({
      recovery: { kind: 'v2', payload: ACTIVE_PAYLOAD },
      sourceUuid: 'state-1',
    });
    expect(warnings).toEqual([]);
  });

  it('stays quiet when no record parses', () => {
    const malformed = {
      v: 3,
      snapshot: ACTIVE_PAYLOAD.snapshot,
    } as unknown as GoalStateRecordPayloadV2;
    warnings.length = 0;
    const selection = selectGoalRecoveryFromRecords([
      record('state-1', { subtype: 'goal_state', systemPayload: malformed }),
      record('state-2', { subtype: 'goal_state', systemPayload: malformed }),
    ]);
    // Nothing was stepped over to reach an older transition: the newest
    // record is the one reported, and the restore itself fails.
    //
    // 日本語
    // 古い遷移を探すために、新しいレコードを飛ばしてはいません。
    // 最新のレコードを報告し、復元自体は失敗します。
    expect(selection.recovery.kind).toBe('unsupported');
    expect(selection.sourceUuid).toBe('state-2');
    expect(warnings).toEqual([]);
  });

  // 【補足】subtype が goal_state でも type が system でないレコードしか無い場合は、'unsupported' を返し、
  // 理由（reason）に該当レコードの UUID を含めること（ユーザー由来のレコードでゴール状態を偽装させないため【推測】）。
  it('rejects a goal_state payload stored on a non-system record', () => {
    expect(
      recoverGoalFromRecords([
        record('state-1', {
          type: 'user',
          subtype: 'goal_state',
          systemPayload: ACTIVE_PAYLOAD,
        }),
      ]),
    ).toEqual({
      kind: 'unsupported',
      reason: expect.stringContaining('state-1'),
    });
  });

  // 【補足】停止系・完了の状態（paused / blocked / usage_limited / complete）も表示用にはそのまま復元するが、
  // activity は 'idle' のままで、勝手に active にして自動実行を再開しないこと。
  it.each(['paused', 'blocked', 'usage_limited', 'complete'] as const)(
    'restores %s state for display without making it active',
    (status) => {
      const payload: GoalStateRecordPayloadV2 = {
        ...ACTIVE_PAYLOAD,
        snapshot: {
          ...ACTIVE_PAYLOAD.snapshot,
          goal: { ...ACTIVE_PAYLOAD.snapshot.goal!, status },
        },
      };

      const recovery = recoverGoalFromRecords([
        record('state-1', {
          subtype: 'goal_state',
          systemPayload: payload,
        }),
      ]);

      expect(recovery).toEqual({ kind: 'v2', payload });
      if (recovery.kind === 'v2') {
        expect(recovery.payload.snapshot.activity).toBe('idle');
        expect(recovery.payload.snapshot.goal?.status).toBe(status);
      }
    },
  );

  // 【補足】旧形式カードしか無いトランスクリプトからは、カードの種類に関係なく何も復元しない（{ kind: 'none' }）こと。
  it.each(['set', 'checking', 'achieved', 'cleared', 'paused'])(
    'restores no Goal from a transcript whose only Goal records are legacy %s cards',
    (kind) => {
      // Builds before #7895 journaled goal_status cards, not state. They are
      // history: nothing is migrated from them, whatever the card says.
      //
      // 日本語
      // #7895 より前のビルドが記録したのは goal_status カードであり、ゴール状態ではありません。
      // カードは履歴なので、記載内容にかかわらず、何も移行しません。
      expect(
        recoverGoalFromRecords([
          record('legacy', {
            subtype: 'slash_command',
            systemPayload: {
              phase: 'result',
              rawCommand: '/goal ship it',
              outputHistoryItems: [
                {
                  type: 'goal_status',
                  kind,
                  condition: 'ship it',
                  iterations: 19,
                  setAt: 42,
                },
              ],
            },
          }),
        ]),
      ).toEqual({ kind: 'none' });
    },
  );
});
