/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Summaries for the waiting card: the task's daily Q&A calendar and token usage.
// 待機カード向けの集計: タスクの日別 Q&A カレンダーとトークン使用量。
//
// 【補足】このファイルの役割: LLM の応答待ちの間に表示される「待機カード」のデータを作る純粋関数群。
// - buildWaitingActivity(): メッセージ履歴を GitHub の草（contribution graph）のような
//   44 週 × 7 日のカレンダーセルに集計する。
// - buildWaitingTokenUsage(): アシスタント応答のトークン使用量（入力/出力/キャッシュ）を合計する。
// App.tsx と e2e/waiting-minigame-harness.tsx から呼ばれる。React に依存しないのでテストしやすい。

export const WAITING_ACTIVITY_WEEKS = 44;
export const WAITING_ACTIVITY_DAYS = 7;
export const WAITING_ACTIVITY_CELLS =
  WAITING_ACTIVITY_WEEKS * WAITING_ACTIVITY_DAYS;

// 【補足】カレンダーの 1 セル（= ローカル時間の 1 日）。startAt/endAt はエポックミリ秒。
export interface WaitingActivityDay {
  /** Local midnight at the start of the day. （その日の開始時刻＝ローカル時間の午前 0 時） */
  startAt: number;
  /** Local midnight at the start of the next day. （翌日の午前 0 時。半開区間 [startAt, endAt) の終端） */
  endAt: number;
  count: number;
  /** First message that day, preferring the user question. （その日の最初のメッセージ ID。ユーザーの質問を優先。セルのクリックでジャンプする先） */
  messageId?: string;
  /** Calendar placeholders after today, rendered without interaction. （今日より後の空セル。操作不可で描画される） */
  future?: boolean;
}

// 【補足】集計に必要な最小限のメッセージ形。UI 側のメッセージ型をそのまま渡せるよう全項目省略可。
export interface WaitingActivityMessage {
  id?: string;
  role?: string;
  timestamp?: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
  };
}

export interface WaitingActivityOptions {
  weeks?: number;
  /** Test seam for the local "today" anchor. （テスト用に「今日」の基準時刻を差し替える口） */
  now?: number;
}

export interface WaitingTokenUsage {
  input: number;
  output: number;
  cached: number;
  context?: number;
  contextLimit?: number;
}

export interface WaitingTokenUsageFallback {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  /** The connection-level usage object keeps the daemon's wire field name. （接続レベルの usage オブジェクトはデーモンの通信上のフィールド名 cachedReadTokens をそのまま使う） */
  cachedReadTokens?: number;
}

// 【補足】`value is number` は TypeScript の型ガード（type predicate）。true を返したブロック内では
// value が number 型として扱われる（Java の instanceof 後のキャスト不要版のようなもの）。
function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function startOfLocalDay(value: number): number {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function addLocalDays(value: number, days: number): number {
  // setDate keeps local midnight stable across daylight-saving changes.
  // setDate で日付を進めると、夏時間の切り替えをまたいでもローカルの午前 0 時がずれない
  // （24*60*60*1000 ミリ秒を足す方式だと 23 時や 1 時になってしまう）。
  const date = new Date(value);
  date.setDate(date.getDate() + days);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

// 【補足】月曜からの日数（月=0 … 日=6）。Date.getDay() は日曜=0 なので +6 して 7 で割った余りを取る。
function mondayOffset(value: number): number {
  return (new Date(value).getDay() + 6) % 7;
}

/**
 * Groups user and assistant messages into a fixed 44-week calendar. Each cell
 * is one local day and columns are Monday-to-Sunday weeks.
 *
 * 日本語
 * user/assistant のメッセージを固定 44 週のカレンダーに振り分ける。各セルはローカル時間の 1 日で、
 * 列は月曜〜日曜の 1 週間。
 * 【補足】処理手順:
 *   1. 今週の月曜から (weeks-1) 週さかのぼった日を gridStart とし、weeks*7 個の空セルを作る
 *      （今日より後のセルは future=true）。日付→セル番号の Map も作る。
 *   2. 各メッセージのタイムスタンプを日付に丸めてセルの count を加算する（範囲外・未来は無視）。
 *   3. セルごとに代表メッセージ（anchor）を決める。基本は最初のメッセージだが、
 *      ユーザーの質問が後から来たらそちらで上書きする。
 *   `cells[index]!` の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション。
 */
export function buildWaitingActivity(
  messages: readonly WaitingActivityMessage[],
  options: WaitingActivityOptions = {},
): WaitingActivityDay[] {
  const weeks = Math.max(
    1,
    Math.floor(options.weeks ?? WAITING_ACTIVITY_WEEKS),
  );
  const cellCount = weeks * WAITING_ACTIVITY_DAYS;
  const today = startOfLocalDay(options.now ?? Date.now());
  const gridStart = addLocalDays(
    today,
    -(mondayOffset(today) + (weeks - 1) * WAITING_ACTIVITY_DAYS),
  );
  const cells: WaitingActivityDay[] = [];
  const indexByDay = new Map<number, number>();
  for (let index = 0; index < cellCount; index++) {
    const dayStart = addLocalDays(gridStart, index);
    indexByDay.set(dayStart, index);
    cells.push({
      startAt: dayStart,
      endAt: addLocalDays(dayStart, 1),
      count: 0,
      ...(dayStart > today ? { future: true } : {}),
    });
  }

  const anchors: Array<{ id: string; role: string } | undefined> = [];
  for (const message of messages) {
    if (
      (message.role !== 'user' && message.role !== 'assistant') ||
      !isTimestamp(message.timestamp)
    ) {
      continue;
    }
    const index = indexByDay.get(startOfLocalDay(message.timestamp));
    if (index === undefined || cells[index]!.future) continue;
    cells[index]!.count += 1;
    const anchor = anchors[index];
    if (
      message.id &&
      (!anchor || (message.role === 'user' && anchor.role !== 'user'))
    ) {
      anchors[index] = { id: message.id, role: message.role };
    }
  }
  anchors.forEach((anchor, index) => {
    if (anchor) cells[index]!.messageId = anchor.id;
  });
  return cells;
}

/** Sums assistant usage across the task; falls back to the latest usage event. （タスク全体のアシスタント使用量を合計し、無ければ最新の usage イベントを使う） */
// 【補足】メッセージ単位の usage が 1 件も無い（input と output が両方 0）場合だけ fallback を採用する。
// context/contextLimit（現在のコンテキスト長と上限）は渡されたときだけ結果に含める
// （`...(cond ? {x} : {})` は条件付きでプロパティを追加するスプレッド構文の定番パターン）。
export function buildWaitingTokenUsage(
  messages: readonly WaitingActivityMessage[],
  fallback: WaitingTokenUsageFallback = {},
  context?: number,
  contextLimit?: number,
): WaitingTokenUsage {
  let input = 0;
  let output = 0;
  let cached = 0;
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.usage) continue;
    input += Math.max(0, message.usage.inputTokens ?? 0);
    output += Math.max(0, message.usage.outputTokens ?? 0);
    cached += Math.max(0, message.usage.cachedTokens ?? 0);
  }
  if (input === 0 && output === 0) {
    input = Math.max(0, fallback.inputTokens ?? 0);
    output = Math.max(0, fallback.outputTokens ?? 0);
    cached = Math.max(
      0,
      fallback.cachedTokens ?? fallback.cachedReadTokens ?? 0,
    );
  }
  return {
    input,
    output,
    cached,
    ...(context !== undefined ? { context: Math.max(0, context) } : {}),
    ...(contextLimit !== undefined
      ? { contextLimit: Math.max(0, contextLimit) }
      : {}),
  };
}
