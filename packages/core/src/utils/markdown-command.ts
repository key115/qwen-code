/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Markdown 形式のカスタムコマンド定義ファイル
// （先頭に YAML フロントマター、本文がプロンプト）を解析する。
// 主な呼び出し元: packages/cli/src/services/FileCommandLoader.ts（.qwen/commands 配下の .md を
// スラッシュコマンドとして読み込む）、packages/cli/src/services/markdown-command-parser.ts、
// packages/core/src/extension/managed-package.ts / managed-skill-content.ts。

import { z } from 'zod';
import { parse as parseYaml } from './yaml-parser.js';
import { normalizeContent } from './textUtils.js';

/**
 * Defines the Zod schema for a Markdown command definition file.
 * The frontmatter contains optional metadata, and the body is the prompt.
 *
 * 日本語
 * Markdown コマンド定義ファイル用の Zod スキーマを定義する。
 * フロントマターは任意のメタデータを持ち、本文がプロンプトになる。
 * 【補足】Zod は実行時バリデーションライブラリ。`.passthrough()` は未定義のキーも
 * 捨てずに残す指定で、将来の追加フィールドやツール固有キーを許容するため。
 * `disable-model-invocation` はモデルからの自動呼び出しを禁止するフラグで、
 * packages/cli/src/services/FileCommandLoader.ts で読まれる。
 */
export const MarkdownCommandDefSchema = z.object({
  frontmatter: z
    .object({
      description: z.string().optional(),
      'argument-hint': z.string().optional(),
      when_to_use: z.string().optional(),
      'disable-model-invocation': z.boolean().optional(),
    })
    .passthrough()
    .optional(),
  prompt: z.string({
    error: (issue) =>
      issue.input === undefined
        ? 'The prompt content is required.'
        : 'The prompt content must be a string.',
  }),
});

// 【補足】`z.infer` でスキーマから TypeScript 型を自動導出する（型定義を二重管理しないため）。
export type MarkdownCommandDef = z.infer<typeof MarkdownCommandDefSchema>;

/**
 * Parses a Markdown command file with optional YAML frontmatter.
 *
 * 日本語
 * 任意の YAML フロントマターを持つ Markdown コマンドファイルを解析する。
 * 【補足】この関数自体はスキーマ検証をしない。検証は呼び出し側で
 * MarkdownCommandDefSchema.safeParse() 等を使って行う。
 * @param content The file content（ファイル内容）
 * @returns Parsed command definition with frontmatter and prompt（フロントマターとプロンプトを持つ解析済み定義）
 */
export function parseMarkdownCommand(content: string): MarkdownCommandDef {
  // 【補足】BOM 除去と改行コードの LF 統一を先に行い、下の正規表現が CRLF でも動くようにする。
  const normalizedContent = normalizeContent(content);

  // Match YAML frontmatter pattern: ---\n...\n---\n
  // Allow empty frontmatter: ---\n---\n
  // YAML フロントマター（---\n...\n---\n）にマッチさせる。
  // 空のフロントマター（---\n---\n）も許可する。
  // 【補足】グループ 1 = フロントマター本体（空なら undefined）、グループ 2 = 本文。
  const frontmatterRegex = /^---\n(?:([\s\S]*?)\n)?---(?:\n|$)([\s\S]*)$/;
  const match = normalizedContent.match(frontmatterRegex);

  if (!match) {
    // No frontmatter, entire content is the prompt
    // フロントマターが無い場合は内容全体がプロンプト
    return {
      prompt: normalizedContent.trim(),
    };
  }

  // 【補足】配列の分割代入。先頭（マッチ全体）は捨て、undefined のグループには既定値 '' を入れる。
  const [, frontmatterYaml = '', body] = match;

  // Parse YAML frontmatter if not empty
  // フロントマターが空でなければ YAML として解析する（失敗時は原因付きのエラーにする）
  let frontmatter: Record<string, unknown> | undefined;
  if (frontmatterYaml.trim()) {
    try {
      frontmatter = parseYaml(frontmatterYaml) as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `Failed to parse YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    frontmatter,
    prompt: body.trim(),
  };
}
