/**
 * Synthetic ids for compact-mode aggregated tool runs.
 * `mergeCompactToolGroups` builds them via `summaryRunId`; render paths detect
 * them through the shared predicate so the prefix scheme lives in one place.
 *
 * 日本語
 * コンパクトモードで集約されたツール実行（tool run）用の合成 ID。
 * `mergeCompactToolGroups`（components/MessageList.tsx）が `summaryRunId` で生成し、描画側は
 * 共通の判定関数でそれを検出する。こうしてプレフィックスの規則を 1 か所にまとめている。
 * 【補足】ID は `summary-<集約の先頭メンバーの ID>`。summaryRunFirstMemberId() で先頭メンバー ID を
 * 取り出せる。利用箇所: components/MessageList.tsx、components/MessageItem.tsx。
 */
export const SUMMARY_RUN_ID_PREFIX = 'summary-';

export const summaryRunId = (firstMemberId: string): string =>
  `${SUMMARY_RUN_ID_PREFIX}${firstMemberId}`;

export const isSummaryRunId = (id: string): boolean =>
  id.startsWith(SUMMARY_RUN_ID_PREFIX);

export const summaryRunFirstMemberId = (id: string): string | undefined =>
  isSummaryRunId(id) ? id.slice(SUMMARY_RUN_ID_PREFIX.length) : undefined;
