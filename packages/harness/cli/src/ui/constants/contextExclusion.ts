/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「コンテキストから除外された」ことを示す表示文言の定数を置く。
// モデルが応答を拒否（refusal）した場合、その応答テキストは画面には残すが、
// 以降の会話でモデルに送る履歴（コンテキスト）には含めない。その旨をユーザーに伝える注記。
// 呼び出し元: components/HistoryItemDisplay.tsx が、履歴項目の excludedFromContext が true のときにこの文言を表示する。
// 文言の意味:「拒否されたモデルのテキストは、今後のコンテキストには含まれません。」
export const REFUSED_MODEL_TEXT_EXCLUDED_NOTICE =
  "The refused model text won't be included in future context.";
