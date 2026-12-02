/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/export json` の出力形式を担うフォーマッター。
// normalize.ts の normalizeSessionData() で正規化済みの ExportSessionData を、
// 2 スペースインデント付きの 1 つの JSON 文字列に変換する。
// 呼び出し元: packages/cli/src/ui/commands/exportCommand.ts の exportSessionAction()（format: 'toJson'）、
// packages/cli/src/serve/server/session-export.ts の EXPORT_FORMATS（serve 側のエクスポート API）。
// 関連: 同ディレクトリの jsonl.ts / markdown.ts / html.ts が他の出力形式を担当する。

// 【補足】`import type` は型情報だけを読み込む ESM 構文。コンパイル後の JS からは消えるため、
// Java の import と違い実行時の依存（モジュール読み込み）を発生させない。
import type { ExportSessionData } from '../types.js';

/**
 * Converts ExportSessionData to JSON format.
 * Outputs a single JSON object containing the entire session.
 *
 * 日本語
 * ExportSessionData を JSON 形式に変換する。
 * セッション全体を含む単一の JSON オブジェクトを出力する。
 * 【補足】JSON.stringify の第 3 引数 2 はインデント幅。undefined のプロパティは出力から省かれる。
 */
export function toJson(sessionData: ExportSessionData): string {
  return JSON.stringify(sessionData, null, 2);
}
