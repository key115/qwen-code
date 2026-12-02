// 【補足】このファイルの役割: サイドバーの「ピン留め」セクション内の並び順を決める比較関数を提供する。
// WebShellSidebar.tsx と activity-model.ts から Array.prototype.sort() の比較関数として使われる。
// `import type` は型情報だけを取り込み、JS 出力には残らない（Java の import と違い実行時依存を作らない）。
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

// 【補足】pinnedAt（ISO 文字列）をミリ秒に変換する。未設定や不正な日時は Date.parse が NaN を返すので 0 扱い
// （= 最も古いピンとして先頭に並ぶ）。`??` は null/undefined のときだけ右辺を使う演算子。

function getPinnedSectionOrderTime(session: DaemonSessionSummary): number {
  const pinnedAt = Date.parse(session.pinnedAt ?? '');
  return Number.isFinite(pinnedAt) ? pinnedAt : 0;
}

// Pin order is stable: sessions sort by when they were pinned (new pins
// append at the bottom), never by last activity.
// ピン留め順は安定している: セッションはピン留めした時刻順に並び（新しいピンは末尾に追加される）、
// 最終アクティビティ順では並べない。
// 【補足】ピン時刻が同じ場合は sessionId の文字列比較で順序を確定させ、描画ごとに順番が揺れないようにする。
export function comparePinnedSectionSessions(
  a: DaemonSessionSummary,
  b: DaemonSessionSummary,
): number {
  const byPinTime = getPinnedSectionOrderTime(a) - getPinnedSectionOrderTime(b);
  if (byPinTime !== 0) return byPinTime;
  return a.sessionId.localeCompare(b.sessionId);
}
