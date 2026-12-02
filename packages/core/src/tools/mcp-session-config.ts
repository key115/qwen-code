/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー設定（MCPServerConfig）のうち「セッション単位で
// 投影される」項目（trust / alwaysLoadTools / includeTools / excludeTools）を正規化し、
// 意味的に同じ設定なら同じ文字列キーになるようにする。
// 主な呼び出し元: packages/core/src/tools/mcp-client-manager.ts の singleSessionConnectedKeyOf()
// （接続 ID と mcpSessionMetadataKey() を連結し、単一セッションで再接続が必要かの判定キーに使う）、
// packages/core/src/tools/session-mcp-view.ts（include/exclude フィルタの正規化と、
// updateConfig() でツール等の再登録が必要かの判定）。
// キーが不要に変わると「再登録（registration churn）」が起きるため、順序・重複・引数部を無視する。

import type { MCPServerConfig } from '../config/config.js';

// 【補足】includeTools のエントリは "toolName(args...)" のように括弧付きの引数指定を含みうる。
// 最初の '(' より前だけを取り出してツール名に正規化する（例: "run(ls)" → "run"）。
export function normalizeMcpIncludeEntry(entry: string): string {
  const paren = entry.indexOf('(');
  return paren === -1 ? entry : entry.slice(0, paren);
}

/**
 * Filter lists arrive straight from settings files without schema
 * coercion, so shapes like `excludeTools: "x"` or `includeTools: [123]`
 * are possible. Coerce to the nearest valid form so the metadata key and
 * the runtime filter stay total and agree with each other instead of
 * throwing.
 *
 * 日本語
 * フィルタリストは設定ファイルからスキーマによる型変換なしにそのまま渡されるため、
 * `excludeTools: "x"` や `includeTools: [123]` のような形もありうる。例外を投げる代わりに
 * 最も近い有効な形へ変換し、メタデータキーと実行時フィルタが常に値を返し（total）、
 * 互いに一致するようにする。
 * 【補足】配列でなければ空配列、配列なら文字列要素だけを残す。
 * `(entry): entry is string => ...` は型ガード（type predicate）で、filter 後の型を string[] に絞り込む。
 */
export function coerceMcpFilterEntries(entries: unknown): string[] {
  return (Array.isArray(entries) ? entries : []).filter(
    (entry): entry is string => typeof entry === 'string',
  );
}

// 【補足】フィルタを「型変換 →（include の場合）括弧部除去 → 重複除去 → ソート」して、
// 順序や重複の違いがキーに影響しないようにする。
function normalizeFilter(
  entries: readonly string[] | undefined,
  stripParenthesizedSuffix: boolean,
): string[] {
  const normalized = coerceMcpFilterEntries(entries).map((entry) =>
    stripParenthesizedSuffix ? normalizeMcpIncludeEntry(entry) : entry,
  );
  return [...new Set(normalized)].sort();
}

/**
 * Stable identity for MCP settings projected into one session rather than
 * used to create the transport. Semantically equivalent filters share a key:
 * order, duplicates, and include-list argument suffixes do not cause
 * registration churn. An absent include list remains distinct from an empty
 * one because they mean "allow all" and "allow none", respectively.
 *
 * 日本語
 * トランスポートの生成には使われず、1 つのセッションに投影される MCP 設定の安定した識別子。
 * 意味的に等価なフィルタは同じキーを共有する: 順序・重複・include リストの引数接尾辞の違いでは
 * 再登録が発生しない。include リストが「無い」場合と「空」の場合は区別したままにする。
 * それぞれ「すべて許可」と「何も許可しない」を意味するため。
 * 【補足】戻り値は JSON 文字列。mcp-client-manager.ts で `${接続ID}|${このキー}` として使われる。
 */
export function mcpSessionMetadataKey(config: MCPServerConfig): string {
  return JSON.stringify({
    trust: config.trust ?? null,
    alwaysLoadTools: config.alwaysLoadTools === true,
    // An absent allowlist accepts every name, while an explicit empty
    // allowlist accepts none. JSON `null` is treated as absent because
    // every runtime filter treats a falsy include list as "allow all".
    //
    // 日本語
    // 許可リストが無ければすべての名前を受け入れ、明示的な空の許可リストは何も受け入れない。
    // JSON の `null` は「無い」と同じに扱う。実行時フィルタはいずれも falsy な include リストを
    // 「すべて許可」とみなすため。
    // 【補足】`== null` は null と undefined の両方に一致する（`===` との違いに注意）。
    includeTools:
      config.includeTools == null
        ? null
        : normalizeFilter(config.includeTools, true),
    excludeTools: normalizeFilter(config.excludeTools, false),
  });
}
