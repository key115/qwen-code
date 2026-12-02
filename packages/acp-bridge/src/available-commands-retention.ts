/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP の `session_update` イベントのうち
// `available_commands_update`（利用可能なスラッシュコマンド一覧の通知）を判定し、
// `_meta.availableSkillDetails`（スキルの詳細情報。サイズが大きくなりがち）を取り除いた
// 軽量版イベントを作るユーティリティ。
// - packages/acp-bridge/src/eventBus.ts の retainCommandSnapshot() などから呼ばれ、
//   リプレイ用リングバッファに保持するイベントを小さくする（元の完全なイベントは
//   「最新のコマンド一覧スナップショット」として 1 件だけ別に保持される）。
// - packages/cli/src/serve/skill-details-redaction.ts でも SDK 向け出力（SSE / load 応答）の
//   秘匿化に再利用されている。

// 【補足】unknown をプレーンなオブジェクト（Record）として扱えるか判定する型ガード的ヘルパー。
// null・配列・プリミティブは undefined を返す。Java の `instanceof Map` 判定に近い役割。
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// 【補足】イベントが available_commands_update なら、その中身を取り出して返す。
// ACP の通知は `data.update.sessionUpdate` のように `update` で包まれる形（wrapped=true）と、
// `data.sessionUpdate` のように直接置かれる形（wrapped=false）の両方があり得るため、両方を吸収する。
// 戻り値の型はユニオン型（`{...} | undefined`）で、該当しなければ undefined。
function commandUpdate(event: { type: string; data: unknown }):
  | {
      data: Record<string, unknown>;
      update: Record<string, unknown>;
      wrapped: boolean;
    }
  | undefined {
  if (event.type !== 'session_update') return undefined;
  const data = asRecord(event.data);
  if (!data) return undefined;
  const wrapped = asRecord(data['update']);
  const update = wrapped ?? data;
  if (update['sessionUpdate'] !== 'available_commands_update') return undefined;
  return { data, update, wrapped: wrapped !== undefined };
}

// 【補足】利用可能コマンド一覧の更新イベントかどうかを返す。
// eventBus.ts でスナップショットとして別保持すべきイベントかの判定に使われる。
export function isAvailableCommandsEvent(event: {
  type: string;
  data: unknown;
}): boolean {
  return commandUpdate(event) !== undefined;
}

// 【補足】イベントから `_meta.availableSkillDetails` だけを取り除いたコピーを返す。
// - ジェネリクス `<T extends {...}>` により、呼び出し元の具体的なイベント型（BridgeEvent など）を
//   そのまま戻り値の型として保つ（Java の `<T extends Base> T f(T x)` と同じ考え方）。
// - 対象外のイベント、または削除すべきキーが無い場合は「同じ参照」をそのまま返す。
//   呼び出し側（eventBus.ts）は `retained === event` の参照比較で「変更なし」を判定しているため、
//   不要なコピーを作らないことが重要。
// - 元オブジェクトは変更せず（イミュータブル）、スプレッド構文 `{ ...x }` で浅いコピーを作る。
// - `_meta` に他のキーが残らなければ `_meta` 自体を削除する。
export function omitAvailableSkillDetails<
  T extends { type: string; data: unknown },
>(event: T): T {
  const command = commandUpdate(event);
  if (!command) return event;
  const meta = asRecord(command.update['_meta']);
  if (!meta || !('availableSkillDetails' in meta)) return event;
  const trimmedMeta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (key !== 'availableSkillDetails') trimmedMeta[key] = value;
  }
  const update = { ...command.update };
  if (Object.keys(trimmedMeta).length > 0) {
    update['_meta'] = trimmedMeta;
  } else {
    delete update['_meta'];
  }
  // 【補足】元の形（update で包まれていたか否か）を保ったまま data を差し替える。
  return {
    ...event,
    data: command.wrapped ? { ...command.data, update } : update,
  };
}
