/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーの出力言語設定ファイル（output-language.md）を読み込み、
// サイドクエリ（メイン会話とは別に裏で行う小さな LLM 呼び出し。セッションタイトル生成や要約など）の
// システム指示に追記する文言を組み立てる。
// 主な呼び出し元: packages/core/src/utils/sideQuery.ts の runSideQuery()、
// packages/core/src/services/sessionTitle.ts（タイトル生成で独自にシステム指示へ追記）。
// ファイルパスは Config.getOutputLanguageFilePath()（packages/core/src/config/config.ts）から得る。

import { readFile } from 'node:fs/promises';

// 【補足】設定ファイルを UTF-8 で読み、前後の空白を除いた内容を返す。
// パス未指定・空ファイル・読み込み失敗（ファイルが無い等）はすべて undefined を返し、
// 呼び出し側では「言語指定なし」として扱う（例外は握りつぶす設計）。
export async function readOutputLanguagePreference(
  filePath: string | undefined,
): Promise<string | undefined> {
  if (!filePath) return undefined;

  try {
    return (await readFile(filePath, 'utf8')).trim() || undefined;
  } catch {
    return undefined;
  }
}

// 【補足】言語設定の本文を、「この設定はシステム指示内の以前の言語選択ルールより優先する」という
// 前置き 2 文と結合してシステム指示用の文字列にする。設定が無ければ undefined（追記しない）。
export function formatOutputLanguageInstruction(
  preference: string | undefined,
): string | undefined {
  if (!preference) return undefined;

  return [
    'Follow the user-visible output language preference below for this side query.',
    'This preference overrides any earlier language-selection rule in this system instruction.',
    preference,
  ].join('\n\n');
}
