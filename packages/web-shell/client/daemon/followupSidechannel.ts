/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンから届く「フォローアップ提案（followup_suggestion）」イベントを、
// React の状態管理の外側（モジュールスコープ）に保持して配信する小さなサイドチャネル（sidechannel）。
// daemon/session/DaemonSessionProvider.tsx がイベントを parse/publish し、
// daemon/useDaemonFollowupSuggestion.ts が subscribe/get で購読する
// （useSyncExternalStore 向けの subscribe/getSnapshot 形式【推測】）。
import type { DaemonFollowupSuggestionData } from '@qwen-code/sdk/daemon';

// 【補足】モジュールレベルの変数なので、ページ内で 1 つだけ存在するシングルトン的な状態になる
// （Java の static フィールドに近い）。
const listeners = new Set<() => void>();
let lastFollowupSuggestion: DaemonFollowupSuggestionData | undefined;

export function getSidechannelFollowupSuggestion():
  | DaemonFollowupSuggestionData
  | undefined {
  return lastFollowupSuggestion;
}

// 【補足】購読関数。戻り値は購読解除用の関数（React の useEffect クリーンアップ等で呼ぶ）。
export function subscribeSidechannelFollowupSuggestion(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishSidechannelFollowupSuggestion(
  suggestion: DaemonFollowupSuggestionData,
): void {
  // 【補足】スプレッドで浅いコピーを作り、参照が毎回変わるようにする（購読側の変更検知のため）。
  lastFollowupSuggestion = { ...suggestion };
  notifySidechannelFollowupListeners();
}

export function clearSidechannelFollowupSuggestion(): void {
  if (lastFollowupSuggestion === undefined) return;
  lastFollowupSuggestion = undefined;
  notifySidechannelFollowupListeners();
}

function notifySidechannelFollowupListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

// 【補足】unknown 型で受け取ったイベントを 1 段ずつ型チェック（型の絞り込み / narrowing）して、
// type === 'followup_suggestion' かつ sessionId・空でない suggestion・promptId がすべて文字列の場合だけ
// DaemonFollowupSuggestionData を返す。形が合わなければ undefined（例外は投げない）。
export function parseSidechannelFollowupSuggestion(
  event: unknown,
): DaemonFollowupSuggestionData | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const record = event as Record<string, unknown>;
  if (record['type'] !== 'followup_suggestion') return undefined;
  const data = record['data'];
  if (!data || typeof data !== 'object') return undefined;
  const dataRecord = data as Record<string, unknown>;
  const sessionId = dataRecord['sessionId'];
  const suggestion = dataRecord['suggestion'];
  const promptId = dataRecord['promptId'];
  if (
    typeof sessionId !== 'string' ||
    typeof suggestion !== 'string' ||
    suggestion.length === 0 ||
    typeof promptId !== 'string'
  ) {
    return undefined;
  }
  return { sessionId, suggestion, promptId };
}
