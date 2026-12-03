/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロバイダーからの SSE ストリームのペイロード解析用の小さな判定関数。

/**
 * Returns true when a raw SSE data field is the protocol terminator. Callers
 * pass the already-trimmed SSE data field. A [DONE] value inside a
 * response envelope remains a skippable payload so that it does not truncate
 * later events in the same stream.
 *
 * 日本語
 * 生の SSE data フィールドがプロトコルの終端記号であれば true を返す。呼び出し側は前後の空白を
 * 除去済みの data を渡す。レスポンスのエンベロープ（JSON の外枠）の中に入っている [DONE] は
 * 読み飛ばし可能なペイロードとして扱い、同じストリームの後続イベントを打ち切らないようにする。
 *
 * 【補足】SSE（Server-Sent Events）は HTTP 上で `data: ...` 行を逐次送るストリーミング形式。
 * OpenAI 互換 API などは最後に `data: [DONE]` を送って終わりを知らせる。
 * 完全一致で判定するのは、JSON の中に "[DONE]" という文字列が含まれていても誤って終了しないため。
 * 呼び出し元: ../../client/impl/inference/inferenceSse.ts、../../qoder/api/client/impl/inference/inference.ts。
 */
export function isSseDone(data: string): boolean {
  return data === '[DONE]';
}
