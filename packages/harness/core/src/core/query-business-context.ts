/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal, content-free business attribution exposed by the main Agent loop.
 * Consumers must keep this callback synchronous and side-effect free.
 *
 * 日本語
 * メインのエージェントループが公開する、内容（プロンプト本文など）を一切含まない最小限の
 * 業務帰属情報（business attribution）。
 * 利用側はこのコールバックを同期的かつ副作用なしに保たなければならない。
 *
 * 【補足】このファイルの役割: 「どのセッション・どのリクエスト群・どの業務 ID に属する処理か」を
 * 外部（課金・計測などのホスト側）へ伝えるための型だけを定義する。
 * 同期・副作用なしが求められるのは、エージェントループの途中で呼ばれるため、
 * 待ち合わせや例外でループを止めてはいけないから。
 * businessId?: の `?` は省略可能プロパティ（Java でいう null 許容フィールドに近い）。
 */
export interface QueryBusinessContext {
  sessionId: string;
  requestSetId: string;
  businessId?: string;
}
