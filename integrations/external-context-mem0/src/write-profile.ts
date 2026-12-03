/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import type { RememberResult } from './types.js';

// 【補足】このファイルの役割: 書き込みツール context_remember の入出力スキーマ、内容の検証、
// 結果をモデル向けメッセージ付きの MCP 結果に変換する処理。write-mcp.ts と write-request-engine.ts から使われる。

// 【補足】書き込み内容として妥当かを判定する:
//   - 4000 コードポイント以下
//   - 対になっていないサロゲート（\p{Cs}、u フラグ付きでは単独サロゲートだけがマッチ）を含まない
//   - 空白・制御文字・書式文字以外の文字を 1 つ以上含む（空白だけ・不可視文字だけの内容を拒否）
// 空白や Unicode はそのまま保存する（正規化や trim はしない）。
export function isValidMemoryContent(value: string): boolean {
  return (
    Array.from(value).length <= 4000 &&
    !/\p{Cs}/u.test(value) &&
    /[^\p{White_Space}\p{Cc}\p{Cf}]/u.test(value)
  );
}

// 【補足】入力スキーマ: content のみ。長さなどの詳細な検証はスキーマではなく isValidMemoryContent() で行い、
// 不正なら failed の結果を返す。describe() の文字列はモデル向けのパラメータ説明になる。
export const writeInputSchema = z
  .object({
    content: z
      .string()
      .describe('Exact text to save, at most 4000 Unicode code points.'),
  })
  .strict();

// 【補足】出力スキーマ: status と、状況に応じた memoryId / providerOperationId、モデル向けの message。
export const writeOutputSchema = z
  .object({
    status: z.enum(['stored', 'accepted', 'failed', 'unknown']),
    memoryId: z.string().optional(),
    providerOperationId: z.string().optional(),
    message: z.string(),
  })
  .strict();

// 【補足】status ごとのモデル向けメッセージ。accepted / unknown では「自動で再送するな」と明示し、
// モデルが勝手に再試行して重複レコードを作るのを防ぐ。
// `RememberResult['status']` はインデックスアクセス型で、ユニオン型の status の値（'stored' | ...）を取り出す。
// Record にしているので、status の種類を追加してメッセージを書き忘れると型エラーになる。
const messages: Record<RememberResult['status'], string> = {
  stored:
    'The provider confirmed that the memory was stored. Search indexing may not be complete yet.',
  accepted:
    'The provider accepted the operation without a confirmed memory ID. Do not submit it again automatically.',
  failed:
    'The memory write was not submitted. Check the content and administrator configuration before trying again.',
  unknown:
    'The memory may have been stored. Do not retry automatically; check the provider before submitting another write.',
};

// 【補足】結果に message を付けて、テキスト（JSON）と structuredContent の両方で返す。
// failed / unknown は isError: true（ツール失敗としてモデルに伝える）。
export function renderRememberResult(result: RememberResult) {
  const structuredContent = { ...result, message: messages[result.status] };
  return {
    isError: result.status === 'failed' || result.status === 'unknown',
    content: [
      { type: 'text' as const, text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
  };
}
