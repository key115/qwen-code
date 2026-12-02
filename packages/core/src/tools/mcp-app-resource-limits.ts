/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP App（MCP サーバーが提供する UI リソース。HTML 等）を
// 読み込む際のサイズ上限・タイムアウトの既定値と、設定値を安全な範囲に丸める関数を定義する。
// 主な利用箇所:
//   - packages/core/src/tools/mcp-tool.ts（実際にリソースを読み込む際に上限を強制する）
//   - packages/core/src/tools/mcp-pool-key.ts（トランスポートプールのキー＝フィンガープリントの計算）
// 両者が同じ関数を使うことで「実際に強制される値」と「プールのキー」がずれないようにしている。

/**
 * Bounds for the per-server MCP App resource limits, shared by the
 * enforcing read site (`mcp-tool.ts`) and the pool fingerprint
 * (`mcp-pool-key.ts`) so the two cannot drift apart.
 *
 * 日本語
 * サーバーごとの MCP App リソース制限の境界値。上限を強制する読み込み側（`mcp-tool.ts`）と
 * プールのフィンガープリント（`mcp-pool-key.ts`）で共有し、両者の値が食い違わないようにする。
 */
// 【補足】既定の最大バイト数は 1 MiB。
export const MCP_APP_RESOURCE_MAX_BYTES_DEFAULT = 1024 * 1024;
// JSON escaping can expand HTML 6x inside the 32 MiB replay envelope.
// JSON エスケープにより HTML は最大 6 倍に膨らみうるため、32 MiB のリプレイ用エンベロープに収まるよう
// 上限（ceiling）を 4 MiB に抑えている。
export const MCP_APP_RESOURCE_MAX_BYTES_CEILING = 4 * 1024 * 1024;
// 【補足】タイムアウトの既定値 10 秒、許容範囲は 100ms〜120 秒。`10_000` の `_` は数値区切り
// （Java の `10_000` と同じ）。
export const MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS = 10_000;
export const MCP_APP_RESOURCE_TIMEOUT_MIN_MS = 100;
export const MCP_APP_RESOURCE_TIMEOUT_MAX_MS = 120_000;

// 【補足】汎用のクランプ関数。value が有限な数値なら小数を切り捨てて [min, max] に収め、
// 未設定（undefined）や NaN/Infinity なら fallback を返す。
// 例: boundedAppLimit(5.7, 10, 1, 4) → 4、boundedAppLimit(undefined, 10, 1, 4) → 10。
export function boundedAppLimit(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(Math.floor(value), max))
    : fallback;
}

/**
 * The byte limit a config actually enforces after clamp/floor/fallback.
 * Hashing this instead of the raw configured value keeps configs with
 * byte-identical enforced policy in one pool entry.
 *
 * 日本語
 * クランプ・切り捨て・フォールバックを経て、設定が実際に強制するバイト上限。
 * 生の設定値ではなくこの値をハッシュすることで、実際に強制されるポリシーが同一の設定
 * （例: 未設定と 1048576 を明示）を同じプールエントリにまとめられる。
 */
export function effectiveAppResourceMaxBytes(
  value: number | undefined,
): number {
  return boundedAppLimit(
    value,
    MCP_APP_RESOURCE_MAX_BYTES_DEFAULT,
    1,
    MCP_APP_RESOURCE_MAX_BYTES_CEILING,
  );
}

/**
 * The deadline a config actually enforces, or null when unset/invalid —
 * the effective fallback then derives from the server `timeout`, which the
 * fingerprint hashes separately.
 *
 * 日本語
 * 設定が実際に強制する期限（ミリ秒）。未設定・不正値なら null を返す。その場合の実効的な
 * フォールバック値はサーバー設定の `timeout` から導出され、そちらはフィンガープリント側で別途
 * ハッシュされる。
 * 【補足】boundedAppLimit と違い fallback を埋めずに null を返すのは、フォールバック値がサーバーの
 * `timeout` に依存し、ここでは決められないため。mcp-tool.ts は戻り値が null かどうかで、不正値の
 * 診断ログ出力や「設定された期限が有効か」の判定も行っている。
 */
export function effectiveAppResourceTimeoutMs(
  value: number | undefined,
): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(
        MCP_APP_RESOURCE_TIMEOUT_MIN_MS,
        Math.min(Math.floor(value), MCP_APP_RESOURCE_TIMEOUT_MAX_MS),
      )
    : null;
}
