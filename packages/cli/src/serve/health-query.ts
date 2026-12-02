/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ヘルスチェック API の `?deep=...` クエリが「詳細（deep）チェック」を
// 要求しているかを判定する小さな関数。`deep=1` / `deep=true` / 値なしの `?deep` を true とみなす
// （Express では `?deep` だけだと値は空文字 '' になる）。それ以外（未指定 undefined、'0'、配列など）は false。
// 呼び出し元: ./routes/health.ts（GET /health）、./run-qwen-serve.ts のヘルスハンドラー。
// routes/health.ts では deep のときブリッジのカウンタ（セッション数など）を集計して返し、
// 既定（deep なし）は `{ status: 'ok' }` だけを返す軽量な死活監視になる（run-qwen-serve.ts の
// ブートストラップ中ハンドラーでは deep 指定時に 503 `degraded` を返す）。
export function isDeepHealthQuery(raw: unknown): boolean {
  return raw === '1' || raw === 'true' || raw === '';
}
