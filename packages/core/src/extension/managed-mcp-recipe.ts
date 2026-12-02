/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed 拡張パッケージに含まれる MCP（Model Context Protocol）サーバー定義
// （ここでは「レシピ」と呼ぶ）を厳格に検証する。
// MCP サーバーは 2 種類の起動方法がある:
// - stdio: command（実行ファイル）と args/env でローカルプロセスを起動し、標準入出力で通信する。
// - リモート: url（SSE）または httpUrl（Streamable HTTP）に接続する。headers で認証ヘッダー等を付けられる。
// 呼び出し元: managed-package.ts の compileManagedExtensionPackage()、managed-package-import.ts、
// packages/cli/src/serve/managed-extension-manifests.ts。

// 【補足】検証済みの MCP レシピの形。type は通信方式（stdio / sse / http）。timeout はミリ秒【推測】。
export interface ManagedMcpRecipe {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  timeout?: number;
  url?: string;
  httpUrl?: string;
  headers?: Record<string, string>;
  type?: 'stdio' | 'sse' | 'http';
}

// 【補足】レシピが不正なときの例外。理由を含めない固定メッセージにしており、
// レシピ中の秘密値（ヘッダーのトークン等）をエラーメッセージに漏らさない意図と考えられる【推測】。
// packages/cli/src/serve/hosted-package-preparation.ts で instanceof により判別される。
export class ManagedMcpRecipeError extends Error {
  constructor() {
    super('Invalid Managed MCP recipe.');
    this.name = 'ManagedMcpRecipeError';
  }
}

// 【補足】許可するキーの一覧。これ以外のキー（例: cwd, trust, includeTools）を含むレシピは拒否する。
const fields = new Set([
  'command',
  'args',
  'env',
  'timeout',
  'url',
  'httpUrl',
  'headers',
  'type',
]);

// 【補足】`value is string` は TypeScript の型ガード（type guard）。true を返した分岐では
// コンパイラが value を string 型として扱う（Java の instanceof パターンマッチに近い）。
// NUL 文字（\0）を含む文字列はプロセス引数や HTTP で問題を起こすため拒否する。
function text(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0');
}

// 【補足】キーも値もすべて文字列のオブジェクト（env や headers 用）かを判定する型ガード。
function strings(value: unknown): value is Record<string, string> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([key, item]) => text(key) && key.length > 0 && text(item),
    )
  );
}

// 【補足】未検証の値を ManagedMcpRecipe として検証し、ディープコピー（structuredClone）を返す。
// 検証内容:
// 1. プレーンオブジェクトであり、許可外のキーが無いこと。timeout は 1〜600000 の整数、type は既知の値。
// 2. command がある場合（stdio）: url/httpUrl/headers を併用しない、args は文字列配列、env は文字列マップ。
// 3. command が無い場合（リモート）: url と httpUrl のどちらか一方だけ、args/env は不可、type は stdio 不可。
//    URL は http/https のみで、URL 内のユーザー名・パスワード・フラグメント（#...）は禁止。
//    ただし allowPlaceholders=true で `${...}` を含む URL は（まだ置換前なので）URL 解析を省略する。
//    ヘッダー名は HTTP の token 文字のみ、値に改行を含まない（ヘッダーインジェクション対策）。
export function parseManagedMcpRecipe(
  value: unknown,
  options: { allowPlaceholders?: boolean } = {},
): ManagedMcpRecipe {
  // 【補足】戻り値型 never は「決して正常に戻らない（必ず throw する）」関数を表す。
  const invalid = (): never => {
    throw new ManagedMcpRecipeError();
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const recipe = value as Record<string, unknown>;
  if (
    Object.keys(recipe).some((key) => !fields.has(key)) ||
    (recipe['timeout'] !== undefined &&
      (!Number.isSafeInteger(recipe['timeout']) ||
        Number(recipe['timeout']) < 1 ||
        Number(recipe['timeout']) > 600_000)) ||
    (recipe['type'] !== undefined &&
      (typeof recipe['type'] !== 'string' ||
        !['stdio', 'sse', 'http'].includes(recipe['type'])))
  )
    invalid();
  if (recipe['command'] !== undefined) {
    if (
      !text(recipe['command']) ||
      !recipe['command'].trim() ||
      recipe['url'] !== undefined ||
      recipe['httpUrl'] !== undefined ||
      recipe['headers'] !== undefined ||
      (recipe['type'] !== undefined && recipe['type'] !== 'stdio') ||
      (recipe['args'] !== undefined &&
        (!Array.isArray(recipe['args']) || !recipe['args'].every(text))) ||
      (recipe['env'] !== undefined && !strings(recipe['env']))
    )
      invalid();
  } else {
    const url = recipe['httpUrl'] ?? recipe['url'];
    if (
      !text(url) ||
      !url.trim() ||
      (recipe['url'] !== undefined && recipe['httpUrl'] !== undefined) ||
      recipe['args'] !== undefined ||
      recipe['env'] !== undefined ||
      recipe['type'] === 'stdio' ||
      (recipe['headers'] !== undefined && !strings(recipe['headers']))
    )
      invalid();
    if (!(options.allowPlaceholders && /\$\{[^}]+\}/u.test(url as string))) {
      try {
        const parsed = new URL(url as string);
        if (
          !['http:', 'https:'].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password ||
          parsed.hash
        )
          invalid();
      } catch {
        invalid();
      }
    }
    if (
      recipe['headers'] !== undefined &&
      Object.entries(recipe['headers'] as Record<string, string>).some(
        ([key, item]) =>
          !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(key) || /[\r\n]/u.test(item),
      )
    )
      invalid();
  }
  return structuredClone(recipe) as ManagedMcpRecipe;
}
