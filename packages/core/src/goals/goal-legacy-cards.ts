/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommandRecordPayload } from '../services/chatRecordingService.js';
import type { GoalRecoveryRecord } from './goal-persistence.js';

/**
 * A running `goal_status` card a build before 2026-07-29 (#7895) journaled
 * inside a `slash_command` record. The runtime does not restore such a Goal;
 * this is what the card still says about it.
 *
 * 日本語
 * 2026年7月29日の #7895 より前のビルドが、`slash_command` のレコードに記録した、実行中の `goal_status` カードです。ランタイムはこのゴールを復元しません。カードに残っている表示内容を表します。
 */
export interface LegacyRunningGoalCard {
  condition: string;
  iterations: number;
  /** Absent when no card of this run carried one. （この実行中に記録したカードのいずれにも値がなければ、省略します。） */
  setAt?: number;
}

/**
 * The newest running (`set` / `checking`) legacy Goal card, when nothing on
 * the transcript has decided the Goal since.
 *
 * A `goal_state` record newer than any card means a build that journals Goal
 * state owns the Goal from there on, whatever it holds: the runtime restores
 * (or does not) from that record, and the older card is history. A newest
 * card that is terminal (`achieved`, `cleared`, ...) means the legacy run
 * ended. Only when the newest Goal record of either kind is a running card
 * is there a Goal the card claims to be running and nothing driving it.
 *
 * `setAt` is carried from the `set` card that opened the run, since only
 * `set` cards were written with one. The walk back stops at a card of
 * another kind or another condition, and at a `goal_state` record: two runs
 * can sit back to back with no terminal card between them, and the
 * condition is what identifies the run.
 *
 * Read for presentation only: the session list's label and the trailing
 * card an ACP replay emits so the running card is not the last word.
 *
 * 日本語
 * トランスクリプトにその後のゴールの状態が記録されていない場合の、最新の実行中（`set` または `checking`）の旧形式ゴールカードです。
 * 全カードより新しい `goal_state` レコードがあれば、以後はゴール状態を記録するビルドが判断します。内容に応じてランタイムはゴールを復元するか、復元せず、古いカードは履歴になります。最新のカードが終端状態（`achieved`、`cleared` など）なら、古い実行は終了しています。どちらの種類も含めた最新のゴールレコードが実行中のカードである場合にのみ、カード上は実行中でも実際には進行する処理がないゴールが残ります。
 * `setAt` を書き込んだのは `set` カードだけなので、実行を開始したカードから引き継ぎます。種類や条件が異なるカード、または `goal_state` レコードに達したらさかのぼる処理を止めます。終了カードが間に入らず2つの実行が続くことがあり、条件で実行を識別するためです。
 * セッション一覧のラベルと、ACP の履歴再生が最後に出すカードの表示用にだけ読み取ります。実行中のカードを最後の表示にしないためです。
 */
export function findRunningLegacyGoalCard(
  records: readonly GoalRecoveryRecord[],
): LegacyRunningGoalCard | undefined {
  let running: LegacyRunningGoalCard | undefined;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (!record) continue;
    if (record.subtype === 'goal_state') {
      // Newer than any card: a journaling build owns the Goal. Older than
      // the running card: the run the card belongs to started after it,
      // so nothing before it can be that run's `set` card.
      //
      // 日本語
      // すべてのカードより新しければ、状態を記録するビルドがゴールを管理します。
      // 実行中のカードより古い場合、そのカードの実行はこのレコードの後に始まったため、
      // このレコードより前にあるカードは、その実行の `set` カードになりません。
      return running;
    }
    const cards = legacyGoalCards(record);
    for (let cardIndex = cards.length - 1; cardIndex >= 0; cardIndex -= 1) {
      const card = cards[cardIndex]!;
      if (running === undefined) {
        if (!isRunningKind(card.kind)) return undefined;
        running = {
          condition: card.condition,
          iterations: card.iterations ?? 0,
          ...(card.setAt !== undefined ? { setAt: card.setAt } : {}),
        };
      } else if (
        !isRunningKind(card.kind) ||
        card.condition !== running.condition
      ) {
        return running;
      } else if (card.setAt !== undefined) {
        return { ...running, setAt: card.setAt };
      }
      if (running.setAt !== undefined) return running;
    }
  }
  return running;
}

/** The card kinds a replay shows; a card of any other kind is not one. （履歴の再生に表示するカードの種類です。それ以外の種類はゴールカードとして扱いません。） */
const GOAL_CARD_KINDS = new Set([
  'set',
  'achieved',
  'cleared',
  'failed',
  'aborted',
  'paused',
  'checking',
]);

interface LegacyGoalCard {
  kind: string;
  condition: string;
  iterations?: number;
  setAt?: number;
}

function isRunningKind(kind: string): boolean {
  return kind === 'set' || kind === 'checking';
}

/**
 * The goal cards one record persisted, oldest first. A transcript is a file:
 * the payload and every entry are checked before a field is read.
 *
 * 日本語
 * 1つのレコードに保存されたゴールカードを古い順に返します。トランスクリプトはファイルなので、フィールドを読む前に内容と各項目を検証します。
 */
function legacyGoalCards(record: GoalRecoveryRecord): LegacyGoalCard[] {
  if (record.type !== 'system' || record.subtype !== 'slash_command') {
    return [];
  }
  const payload = record.systemPayload as SlashCommandRecordPayload | undefined;
  if (
    payload?.phase !== 'result' ||
    !Array.isArray(payload.outputHistoryItems)
  ) {
    return [];
  }
  const cards: LegacyGoalCard[] = [];
  for (const item of payload.outputHistoryItems as unknown[]) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const raw = item as Record<string, unknown>;
    if (raw['type'] !== 'goal_status') continue;
    const kind = raw['kind'];
    const condition = raw['condition'];
    if (
      typeof kind !== 'string' ||
      !GOAL_CARD_KINDS.has(kind) ||
      typeof condition !== 'string'
    ) {
      continue;
    }
    const iterations = finiteNumber(raw['iterations']);
    const setAt = finiteNumber(raw['setAt']);
    cards.push({
      kind,
      condition,
      ...(iterations !== undefined ? { iterations } : {}),
      ...(setAt !== undefined ? { setAt } : {}),
    });
  }
  return cards;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}
