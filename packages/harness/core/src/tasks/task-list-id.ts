/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';

// 【補足】このファイルの役割: タスクリスト（TODO 的なタスク一覧）を保存するときの ID を決める。
// この ID はファイルパスの一部になるため、危険な文字を置換してから使う（パストラバーサル対策）。
// 呼び出し元: packages/harness/core/src/config/config.ts（resolveTaskListId）。保存処理は task-store.ts。

/** Replaces characters that are unsafe in a persisted task path segment. （永続化されるタスクのパス要素として安全でない文字を置き換える） */
// 【補足】英数字・アンダースコア・ハイフン以外はすべて '-' に置換する。例: "../x" → "---x"。
export function sanitizeTaskPathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '-');
}

// 【補足】タスクリスト ID を決める。環境変数 `<接頭辞>TASK_LIST_ID`（既定では QWEN_TASK_LIST_ID）が
// 設定されていればそれを、無ければセッション ID を使う。環境変数で固定すると、複数のセッションで
// 同じタスクリストを共有できる【推測】。`||` なので空文字の環境変数も「未設定」扱いになる。
// env を引数で差し替えられるのはテストのため。
export function resolveTaskListId(options: {
  sessionId: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options.env ?? process.env;
  return sanitizeTaskPathSegment(
    env[`${BRAND_FIXED_ENV_PREFIX}TASK_LIST_ID`] || options.sessionId,
  );
}
