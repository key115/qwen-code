/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 会话关闭时等待后台任务的策略。具体取值由宿主注入；本模块只给缺省值，
 * 不读取任何环境变量。
 *
 * 日本語
 * セッションを閉じる際に、バックグラウンドタスクの終了をどれだけ待つかのポリシー。
 * 具体的な値はホスト（CLI / daemon 等）から注入する。このモジュールは既定値を提供するだけで、
 * 環境変数は一切読まない。
 * 【補足】利用例: packages/harness/cli/src/headless/backgroundWindDownPolicy.ts が環境変数から
 * このポリシーを作り、packages/harness/cli/src/thread-manager/thread-session/threadSession.ts が使う。
 * 「wind down」は「徐々に終わらせる」の意味。
 */
export interface BackgroundWindDownPolicy {
  /** 没有可排续跑后，等待后台任务结束的上限（ms）。0 表示无限等。 （続きの実行をこれ以上予約できなくなった後、バックグラウンドタスクの終了を待つ上限時間（ミリ秒）。0 は無期限に待つ） */
  readonly waitCeilingMs: number;
  /** 会话关闭的硬界（ms）。缺省表示不设硬界。 （セッションを閉じるまでの絶対的な上限（ミリ秒）。省略時は上限なし） */
  readonly boundMs?: number;
}

/** 缺省策略（daemon / ACP / SDK）：600s 等待，10s 有界退出。 （既定ポリシー（daemon / ACP / SDK 向け）: 最大 600 秒待機、10 秒の上限付き終了） */
// 【補足】`as const` で各値をリテラル型かつ readonly にし、`satisfies` で「型注釈で型を広げずに、
// BackgroundWindDownPolicy の形を満たしているかだけをコンパイル時に検査」している。
// Java にはない構文で、値の具体的な型情報を保ったままインターフェース適合をチェックできる。
// 【注意】「10 秒の上限」と「600 秒待機」の関係（どちらが優先されるか）は利用側の実装による。
export const DEFAULT_BACKGROUND_WIND_DOWN_POLICY = {
  waitCeilingMs: 600_000,
  boundMs: 10_000,
} as const satisfies BackgroundWindDownPolicy;
