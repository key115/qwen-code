/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `@<MCPサーバー名>:<リソースURI>` 形式の MCP リソース参照を
// 解析・生成する小さな純粋関数群。解析（matchMcpServerPrefix）と生成（buildMcpResourceRef）を
// 同じファイルに置き、書式のずれを防ぐ。
// 主な呼び出し元: ui/hooks/atCommandProcessor.ts（入力の @ 参照の解決）、
// ui/hooks/useAtCompletion.ts（@ 補完）、ui/components/mcp/steps/ResourceDetailStep.tsx（参照表示）。

/**
 * Match the LONGEST configured MCP server name that prefixes `input` as
 * `<serverName>:`, returning that name plus the remainder after the colon.
 *
 * Longest-prefix (rather than splitting on the first `:`) so a server name
 * that itself contains a `:` — a valid `settings.json` key, e.g. `my:server`
 * — resolves correctly even when a shorter name like `my` is also configured.
 *
 * Iterates the provided names directly (no `in` / prototype walking), so
 * inherited object keys (`__proto__`, `constructor`, …) are never matched.
 *
 * Returns `null` when no configured server name prefixes `input`. The
 * remainder MAY be empty (e.g. the bare `@server:` autocomplete trigger);
 * callers that require a non-empty URI must check `rest` themselves.
 *
 * Shared by `parseMcpResourceRef` (the `@server:uri` injection path) and
 * `getMcpResourceSuggestions` (the `@server:` completion path) so the two
 * stay in lockstep.
 *
 * 日本語
 * 設定済み MCP サーバー名のうち、`input` の先頭に `<serverName>:` として一致する「最も長い」名前を探し、
 * その名前とコロン以降の残りを返す。
 *
 * 最初の `:` で分割するのではなく最長一致にしているのは、名前自体に `:` を含むサーバー
 * （`settings.json` のキーとしては有効。例: `my:server`）を、より短い `my` が同時に設定されていても
 * 正しく解決するため。
 *
 * 渡された名前を直接走査する（`in` 演算子やプロトタイプ探索を使わない）ので、
 * 継承されたオブジェクトキー（`__proto__`, `constructor` など）に誤一致することはない。
 *
 * どのサーバー名も一致しなければ `null` を返す。残り（rest）は空の場合がある
 * （例: `@server:` だけ入力した補完トリガー）。空でない URI が必要な呼び出し側は `rest` を自分で確認すること。
 *
 * `parseMcpResourceRef`（`@server:uri` の注入経路）と `getMcpResourceSuggestions`
 * （`@server:` の補完経路）で共有し、両者の挙動を揃えている。
 */
export function matchMcpServerPrefix(
  input: string,
  serverNames: Iterable<string>,
): { serverName: string; rest: string } | null {
  let serverName: string | null = null;
  for (const name of serverNames) {
    if (
      input.startsWith(`${name}:`) &&
      (serverName === null || name.length > serverName.length)
    ) {
      serverName = name;
    }
  }
  if (serverName === null) return null;
  return { serverName, rest: input.slice(serverName.length + 1) };
}

/**
 * Build the canonical `<serverName>:<uri>` reference for an MCP resource —
 * the exact inverse of {@link matchMcpServerPrefix} (without the leading `@`,
 * which is only the input trigger character). Use this everywhere a reference
 * is rendered or completed (the `@server:uri` hint, the `@server:` autocomplete
 * value) so the format has a single source of truth and can't drift away from
 * the parser: `matchMcpServerPrefix(buildMcpResourceRef(s, u), [s])` round-trips
 * back to `{ serverName: s, rest: u }`.
 *
 * 日本語
 * MCP リソースの正規参照 `<serverName>:<uri>` を組み立てる。{@link matchMcpServerPrefix} の完全な逆変換
 * （先頭の `@` は入力時のトリガー文字にすぎないので含まない）。参照を表示・補完するすべての箇所
 * （`@server:uri` のヒント、`@server:` 補完の値）でこれを使い、書式の唯一の定義元として
 * パーサーとのずれを防ぐ。`matchMcpServerPrefix(buildMcpResourceRef(s, u), [s])` は
 * `{ serverName: s, rest: u }` に戻る（往復変換が成立する）。
 */
export function buildMcpResourceRef(serverName: string, uri: string): string {
  return `${serverName}:${uri}`;
}
