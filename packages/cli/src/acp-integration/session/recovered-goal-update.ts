/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション再開（resume / load）時に、永続化されていた Goal（/goal で設定する
// 長期目標）の状態を復元し、クライアントへ送る ACP の SessionUpdate（goal_state / goal_status カード）を作る。
// - renderPreparedGoalUpdate(): acpAgent.ts のセッション読み込み処理と Session.ts から呼ばれる中心関数。
// - legacyGoalSupersession() / unrestorableGoalStatus(): 復元できない Goal（旧バージョンの記録・読めない記録）に
//   対して「この Goal は復元されていない」ことを示す `cleared` カードを作る。
// - goalPublicationKey(): 同じ復元結果を二重に送らないための重複排除キー。
// 背景: 履歴再生の最後に「実行中」の Goal カードが残っていると、ユーザーは Goal がまだ動いていると誤解するため、
// 実際に駆動していない場合は末尾にそれを打ち消すカードを出す必要がある。
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
  GoalPersistenceUnavailableError,
  type ChatRecord,
  type GoalRecord,
  type GoalRuntime,
  type GoalSnapshotV2,
  type GoalStateCause,
} from '@qwen-code/qwen-code-core';
import { findRunningLegacyGoalCard } from '@qwen-code/qwen-code-core/goals/goal-legacy-cards.js';
import type { HistoryItemGoalStatus } from '../../ui/types.js';
import type { HistoryReplayGoalBootstrap } from './history-replayer.js';
import {
  buildGoalStateUpdate,
  buildGoalStatusUpdate,
} from './emitters/MessageEmitter.js';

// 【補足】renderPreparedGoalUpdate() の戻り値。
// - publicationKey: 送信済みかを判定する重複排除キー（復元原因がある場合のみ）
// - suppressedGoalId: 表示を抑止した Goal の ID（hideRuntimeGoal 指定時）
// - updates: 実際にクライアントへ送る SessionUpdate の配列（空なら送るものなし）
export interface RecoveredGoalUpdate {
  publicationKey?: string;
  suppressedGoalId?: string;
  updates: SessionUpdate[];
}

// 【補足】Goal ランタイムを準備（getRuntime）し、復元結果に応じた更新を作る。処理の流れ:
// 1. ランタイム取得が GoalPersistenceUnavailableError（保存状態を読めない）で失敗したら、
//    unrestorableGoalStatus() で「復元不可」の cleared カードを作って返す。それ以外の例外は再スロー。
// 2. 復元原因（cause）が無い＝何も復元していない場合は、旧形式の実行中カードを打ち消す必要があるかだけ判定する
//    （部分再生 partialReplay のときはページに対象カードが無い可能性があるので出さない）。
// 3. hideRuntimeGoal なら表示せず、重複排除キーと抑止した Goal ID だけ返す。
// 4. bootstrap（再生ページ側で既に送った Goal 状態）がランタイムと同じ goalId・revision なら二重送信しない。
//    そうでなければ goal_state 更新を 1 件作って返す。
export async function renderPreparedGoalUpdate(
  getRuntime: () => Promise<GoalRuntime>,
  options: {
    replayedRecords?: readonly ChatRecord[];
    hideRuntimeGoal?: boolean;
    bootstrap?: HistoryReplayGoalBootstrap;
    previousGoal?: GoalRecord | null;
    /**
     * The replayed page did not end where the transcript does. The
     * recovered state still publishes; a card that supersedes the page's
     * last card does not, since that card may not be on the page at all.
     *
     * 日本語
     * 再生したページがトランスクリプト（会話記録）の末尾で終わっていないことを示す。
     * 復元した状態自体は送信するが、ページ最後のカードを打ち消す（supersede する）カードは送らない。
     * 打ち消す対象のカードがそもそもそのページに含まれていない可能性があるため。
     */
    partialReplay?: boolean;
  } = {},
): Promise<RecoveredGoalUpdate> {
  let runtime;
  try {
    runtime = await getRuntime();
  } catch (error) {
    if (!(error instanceof GoalPersistenceUnavailableError)) throw error;
    const status = unrestorableGoalStatus(
      options.replayedRecords,
      options.bootstrap,
    );
    return { updates: status ? [buildGoalStatusUpdate(status)] : [] };
  }
  const cause = runtime.getRecoveryCause?.();
  const snapshot = runtime.getSnapshot();
  if (!cause) {
    const status = options.partialReplay
      ? undefined
      : legacyGoalSupersession(snapshot, options.replayedRecords);
    return { updates: status ? [buildGoalStatusUpdate(status)] : [] };
  }
  const publicationKey = goalPublicationKey(snapshot, cause);
  if (options.hideRuntimeGoal) {
    return {
      publicationKey,
      ...(snapshot.goal
        ? {
            suppressedGoalId: snapshot.goal.goalId,
          }
        : {}),
      updates: [],
    };
  }
  const bootstrapGoal = options.bootstrap?.goalState?.goal;
  const bootstrapMatchesRuntime =
    bootstrapGoal != null &&
    snapshot.goal?.goalId === bootstrapGoal.goalId &&
    snapshot.goal?.revision === bootstrapGoal.revision;
  return {
    publicationKey,
    updates:
      options.bootstrap && bootstrapMatchesRuntime
        ? []
        : [buildGoalStateUpdate(snapshot, cause, options.previousGoal ?? null)],
  };
}

/** Why a Goal was not restored, as the trailing card tells the user. （Goal が復元されなかった理由。末尾のカードでユーザーに示す文言。UNREADABLE は保存状態が読めない場合、LEGACY は旧バージョンが記録した場合） */
export const UNREADABLE_GOAL_REASON =
  'Goal not restored: its saved state could not be read, so this session is not driving it.';
export const LEGACY_GOAL_REASON =
  'Goal not restored: it was recorded by an earlier version of Qwen Code, so this session is not driving it. Set it again with /goal set.';

/**
 * The trailing `cleared` card for a Goal a build before #7895 recorded as a
 * running card, which this build does not restore.
 *
 * Nothing is wrong with the transcript and nothing was recovered, so this is
 * the one place that says the card is not a running Goal. Emitted only when
 * the runtime drives no Goal and the replay's newest Goal record is that
 * card: a Goal set after the resume, or any `goal_state` record after the
 * card, means a journaling build has had the last word and the card is
 * history the replay already showed as such.
 *
 * 日本語
 * #7895 より前のビルドが「実行中」カードとして記録した Goal に対する、末尾の `cleared` カード。
 * 現在のビルドはそのような Goal を復元しない。
 *
 * トランスクリプトに問題はなく、何も復元していないので、そのカードが実行中の Goal ではないと伝えるのは
 * ここだけになる。出力するのは、ランタイムがどの Goal も駆動しておらず、かつ再生された中で最も新しい
 * Goal 記録がそのカードである場合に限る。再開後に設定された Goal や、そのカードより後の `goal_state` 記録が
 * あれば、ジャーナル（journaling）対応ビルドが最終判断を下しているので、そのカードは再生がすでに履歴として
 * 表示したものにすぎない。
 *
 * 【補足】戻り値の `Omit<HistoryItemGoalStatus, 'id' | 'type'>` は、UI 履歴項目型から id と type を除いた型。
 * 呼び出し側（buildGoalStatusUpdate）が残りを補う。`...(cond ? {...} : {})` はプロパティを条件付きで含める
 * イディオムで、undefined のキーを作らないために使う。
 */
export function legacyGoalSupersession(
  snapshot: GoalSnapshotV2,
  replayedRecords: readonly ChatRecord[] | undefined,
): Omit<HistoryItemGoalStatus, 'id' | 'type'> | undefined {
  if (snapshot.goal !== null || !replayedRecords?.length) return undefined;
  const card = findRunningLegacyGoalCard(replayedRecords);
  if (!card) return undefined;
  return {
    kind: 'cleared',
    condition: card.condition,
    iterations: card.iterations,
    ...(card.setAt !== undefined ? { setAt: card.setAt } : {}),
    lastReason: LEGACY_GOAL_REASON,
  };
}

/**
 * The trailing `cleared` card for a Goal whose saved state could not be
 * read, so that the running card the replay ended on is not the last word.
 *
 * Recovery fails this way only when no `goal_state` record on the transcript
 * parses, so the replay showed a card for none of them: the one running card
 * it can have ended on is a card a pre-#7895 build recorded. The unreadable
 * records are therefore set aside, not taken as the last word the way a
 * readable one is in `legacyGoalSupersession`.
 *
 * 日本語
 * 保存状態を読めなかった Goal に対する末尾の `cleared` カード。再生が最後に表示した「実行中」カードが
 * 最終状態として残らないようにする。
 *
 * 復元がこの形で失敗するのは、トランスクリプト上のどの `goal_state` 記録も解析できなかった場合だけである。
 * したがって再生はそれらのどれについてもカードを表示しておらず、再生が最後に表示し得る実行中カードは
 * #7895 以前のビルドが記録したカードだけになる。そのため読めない記録は脇に置き（除外し）、
 * `legacyGoalSupersession` で読める記録を最終判断とするようには扱わない。
 *
 * 【補足】再生記録が無い場合、または（goal_state 記録を除いた）再生記録に実行中の旧形式カードが見つからない場合は、
 * bootstrap（再生ページ側の Goal 状態）の goalStatus を代わりに使う。どちらも無ければ undefined。
 */
export function unrestorableGoalStatus(
  replayedRecords?: readonly ChatRecord[],
  bootstrap?: HistoryReplayGoalBootstrap,
): Omit<HistoryItemGoalStatus, 'id' | 'type'> | undefined {
  const active =
    (replayedRecords?.length
      ? findRunningLegacyGoalCard(
          replayedRecords.filter((record) => record.subtype !== 'goal_state'),
        )
      : undefined) ?? bootstrap?.goalStatus;
  if (!active) return undefined;
  return {
    kind: 'cleared',
    condition: active.condition,
    iterations: active.iterations,
    ...(active.setAt !== undefined ? { setAt: active.setAt } : {}),
    lastReason: UNREADABLE_GOAL_REASON,
  };
}

// 【補足】復元原因（cause）とスナップショット全体を JSON 化した文字列を重複排除キーにする。
// 同じ内容の復元結果を Session.ts と acpAgent.ts の両経路から二重に送らないために使う【推測】。
// cause が無ければキーも無い（＝送るべき復元結果が無い）。
export function goalPublicationKey(
  snapshot: GoalSnapshotV2,
  cause?: GoalStateCause,
): string | undefined {
  return cause ? `${cause}:${JSON.stringify(snapshot)}` : undefined;
}
