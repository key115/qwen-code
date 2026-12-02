/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Converts TOML command files to Markdown format.
 *
 * 日本語
 * TOML 形式のコマンドファイルを Markdown 形式に変換する。
 *
 * 【補足】このファイルの役割: Gemini CLI 互換のカスタムスラッシュコマンド（`prompt` / `description` を持つ
 * .toml ファイル）を、Qwen Code の Markdown 形式（YAML フロントマター + 本文）に変換する。
 * 主な呼び出し元: packages/cli/src/services/command-migration-tool.ts（コマンド移行）、
 * packages/core/src/extension/gemini-converter.ts（Gemini 拡張機能の変換）。
 */

import toml from '@iarna/toml';
import { stringify as stringifyYaml } from './yaml-parser.js';

// 【補足】TOML コマンドファイルの想定形式（prompt は必須、description は任意）。
export interface TomlCommandFormat {
  prompt: string;
  description?: string;
}

/**
 * Converts a TOML command content to Markdown format.
 * @param tomlContent The TOML file content
 * @returns The equivalent Markdown content
 * @throws Error if TOML parsing fails
 *
 * 日本語
 * TOML のコマンド内容を Markdown 形式に変換する。
 * tomlContent: TOML ファイルの内容
 * 戻り値: 同等の Markdown の内容
 * 例外: TOML の解析に失敗した場合、またはオブジェクトでない/prompt が無い場合は Error を投げる
 *
 * 【補足】出力例（description あり）:
 *   ---
 *   description: ...
 *   ---
 *
 *   <prompt 本文>
 * description が無ければフロントマターなしで prompt 本文 + 改行のみ。
 * YAML 化は yaml-parser.ts の stringify（lineWidth: 0 で自動折り返しを無効化）を使う。
 */
export function convertTomlToMarkdown(tomlContent: string): string {
  let parsed: unknown;
  try {
    // `@iarna/toml` rejects U+FEFF, so a BOM that a Windows editor wrote makes
    // an otherwise valid command file unparseable and the caller drops it.
    // Strip one leading BOM, as the config readers do, and leave line endings
    // and every other character alone.
    //
    // 日本語
    // `@iarna/toml` は U+FEFF を受け付けないので、Windows のエディタが書き込んだ BOM があると、
    // それ以外は正しいコマンドファイルが解析できなくなり、呼び出し側で捨てられてしまう。
    // 設定ファイル読み込み処理と同様に先頭の BOM を 1 つだけ除去し、改行やその他の文字には手を加えない。
    parsed = toml.parse(tomlContent.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(
      `Failed to parse TOML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('TOML content must be an object');
  }

  const obj = parsed as Record<string, unknown>;

  if (typeof obj['prompt'] !== 'string') {
    throw new Error('TOML must contain a "prompt" field');
  }

  const prompt = obj['prompt'];
  const description =
    typeof obj['description'] === 'string' ? obj['description'] : undefined;

  // Generate Markdown
  // Markdown を生成する
  if (description) {
    const frontmatter = stringifyYaml(
      { description },
      { lineWidth: 0 },
    ).trimEnd();

    return `---
${frontmatter}
---

${prompt}
`;
  } else {
    // No frontmatter if no description
    // description が無ければフロントマターは付けない
    return `${prompt}\n`;
  }
}

/**
 * Checks if a file content is in TOML format by attempting to parse it.
 * @param content File content to check
 * @returns true if content is valid TOML
 *
 * 日本語
 * 解析を試みることで、ファイル内容が TOML 形式かどうかを判定する。
 * content: 判定するファイル内容
 * 戻り値: 有効な TOML なら true
 */
export function isTomlFormat(content: string): boolean {
  try {
    // Strip one leading BOM so this detector agrees with
    // `convertTomlToMarkdown`, which accepts BOM-prefixed files. Otherwise the
    // natural `if (isTomlFormat(c)) convertTomlToMarkdown(c)` pair would skip a
    // command a Windows editor saved with a BOM.
    //
    // 日本語
    // 先頭の BOM を 1 つ除去し、BOM 付きファイルを受け付ける `convertTomlToMarkdown` と判定を一致させる。
    // そうしないと、自然な書き方である `if (isTomlFormat(c)) convertTomlToMarkdown(c)` の組み合わせで、
    // Windows のエディタが BOM 付きで保存したコマンドがスキップされてしまう。
    toml.parse(content.replace(/^\uFEFF/, ''));
    return true;
  } catch {
    return false;
  }
}
