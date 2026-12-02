/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Normalize a raw `tools.disabled` settings array into the canonical
 * deduplicated list the agent / restart paths share.
 *
 * Boot path (`cli/src/config/config.ts`'s `disabledTools` array
 * construction) and MCP restart refresh path
 * (`cli/src/acp-integration/acpAgent.ts` post-`restartMcpServer`
 * settings refresh) must agree byte-for-byte on what counts as
 * "disabled" — without that agreement, `ToolRegistry.has(tool.name)`
 * exact-match check silently re-registers tools whose disabled-name
 * carries whitespace (e.g., `' Foo '` typed in settings.json by hand).
 *
 * Lifted from inline implementations so boot path and MCP restart
 * refresh path share a single implementation.
 *
 * Behavior contract:
 *
 *   1. Non-array `raw` (object / number / boolean / null / undefined)
 *      → return `[]`.
 *   2. Non-string entries inside the array → skipped individually
 *      (does NOT abort the whole list — e.g., `[42, 'Foo', null]` → `['Foo']`).
 *   3. Each string entry is `.trim()`-ed.
 *   4. Empty-after-trim entries (`''`, `'  '`, `'\n'`, `'\t'`) → skipped.
 *   5. Duplicates de-duped, preserving first-occurrence order.
 *      Downstream callers materialize the result to `Set<string>`
 *      so order is only meaningful for diagnostic output today,
 *      but this helper preserves it for any future order-sensitive
 *      consumer.
 *
 * The helper does NOT case-fold (e.g., `'Foo'` vs `'foo'` remain
 * distinct) — Stage 1 tool names are case-sensitive throughout
 * `ToolRegistry`, so case-folding here would silently break tool
 * lookups elsewhere. Unicode normalization (`String.prototype.normalize`)
 * is similarly out of scope; if a user pastes a combining-form vs
 * precomposed-form variant they want collapsed, that's a separate
 * decision tracked under workspace settings UX.
 *
 * 日本語
 * `tools.disabled` の入力配列を正規化し、重複を除いてエージェントと再起動処理で共有できる一覧にする。
 * 起動時（`cli/src/config/config.ts` が `disabledTools` を構築するとき）と MCP の再起動時
 * （`cli/src/acp-integration/acpAgent.ts` の `restartMcpServer` 後の設定更新）は、
 * どの名前を無効と扱うかバイト単位で一致する必要がある。一致しないと `ToolRegistry.has(tool.name)` が
 * 完全一致で判定するため、settings.json に `' Foo '` と手入力した場合のように、
 * 無効名に空白があるツールが通知なしに再登録されてしまう。
 * 起動と MCP 再起動時の設定更新が同じ実装を使うよう、個別の処理から切り出した。
 * 1. `raw` が配列でなければ（オブジェクト、数値、真偽値、null、undefined）、`[]` を返す。
 * 2. 配列内の文字列以外の項目は個別に飛ばす。リスト全体は拒否しない（`[42, 'Foo', null]` → `['Foo']`）。
 * 3. 各文字列に `.trim()` を適用する。
 * 4. 空になった項目（`''`、`'  '`、`'\n'`、`'\t'`）は飛ばす。
 * 5. 重複を除き、最初に出た順序を保つ。現状の呼び出し元は結果を `Set<string>` にするので、
 *    順序は診断出力にしか影響しないが、今後の順序に依存する利用先に備えて保持する。
 * 大文字と小文字はそろえない。`'Foo'` と `'foo'` は別の名前になる。Stage 1 のツール名は
 * `ToolRegistry` 全体で大文字と小文字を区別するため、ここでそろえると別の検索が通知なしに壊れる。
 * Unicode の正規化（`String.prototype.normalize`）も対象外。ユーザーが貼り付けた結合文字と
 * 合成済み文字の違いを吸収するかは、ワークスペース設定の UX の課題として別に扱う。
 */
export function normalizeDisabledToolList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
