/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 同一个 sessionId 在同一时刻只允许一个在世会话。`opening` 是装配中、`active` 是已入表，
 * 两者都不幂等复用：daemon 分不清「同一逻辑请求的重传」与「另一个独立 Query」，复用会
 * 静默丢掉第二次请求的 workerArgs / cwd，或在装配失败时回一个实际不存在的会话。
 *
 * 日本語
 * 同じ sessionId で同時に存在できる生存セッションは 1 つだけ。`opening` は組み立て中、
 * `active` はテーブル登録済みを表し、どちらも冪等に再利用しない。daemon は
 * 「同じ論理リクエストの再送」と「別の独立した Query」を区別できないため、再利用すると
 * 2 回目のリクエストの workerArgs / cwd を黙って捨てたり、組み立て失敗時に実在しない
 * セッションを返したりしてしまう。
 *
 * 【補足】このファイルの役割: セッション重複オープン時に投げる専用エラーを定義する。
 * packages/harness/cli/src/thread-manager/threadManager.ts のセッションオープン処理が
 * 'opening' / 'active' 状態の重複を検出したときに throw する。`code` プロパティ
 * （'SESSION_ALREADY_OPEN'）は support/protocolError.ts の normalizeProtocolError() が
 * control_response の `code` として取り出し、SDK 側がそれで分岐する。
 * 【補足】`'opening' | 'active'` は文字列リテラルのユニオン型で、Java の enum に近い役割を
 * 型レベルだけで果たす（実行時には単なる文字列）。
 */
export type ThreadSessionOpenState = 'opening' | 'active';

// 【補足】コンストラクタ引数の `readonly sessionId` のようにアクセス修飾子を付けると、
// TypeScript の「パラメータプロパティ」となり、同名フィールドの宣言と代入を自動で行う
// （Java でフィールド宣言 + this.x = x を書くのと同等）。
export class ThreadSessionAlreadyOpenError extends Error {
  readonly code = 'SESSION_ALREADY_OPEN';

  constructor(
    readonly sessionId: string,
    readonly state: ThreadSessionOpenState,
  ) {
    super(`session ${sessionId} is already open (state=${state})`);
    this.name = 'ThreadSessionAlreadyOpenError';
  }
}
