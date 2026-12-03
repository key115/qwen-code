// 【補足】このファイルの役割: セッションのライブ状態（実行中かどうか等）をデーモンへ
// ポーリングする間隔を決める。workspace-session-live-state.ts から使われ、
// e2e テストでは間隔を短く上書きするために外部から値を渡せるようになっている。
// 既定のポーリング間隔（5 秒）。`5_000` の `_` は数値の区切り文字で値は 5000。
export const SESSION_LIVE_STATE_POLL_MS = 5_000;

// 【補足】外部から渡された値（型が不明なので unknown）を検証し、妥当ならそれを、
// そうでなければ既定値を返す。条件:
// 1. number 型で安全な整数（小数や NaN・Infinity を除外）
// 2. 1 秒以上（短すぎてデーモンを叩きすぎないため）
// 3. 2,147,483,647 ms 以下（setTimeout/setInterval が扱える 32bit 符号付き整数の上限。
//    これを超えると即時発火してしまうブラウザの仕様があるため）
export function resolveSessionLiveStatePollInterval(value: unknown): number {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1_000 &&
    value <= 2_147_483_647
    ? value
    : SESSION_LIVE_STATE_POLL_MS;
}
