/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Sanitize MCP tool `inputSchema.properties` keys so they satisfy the API's
 * wire-format constraint `^[a-zA-Z0-9_.-]{1,64}$`.
 *
 * Some MCP servers (notably ComfyUI-bridging servers like nanobanana2) emit
 * parameter names that embed node ids and node-class names such as
 * `8:BizyAir_NanoBanana2.aspect_ratio`. The `:` character is rejected by the
 * upstream API (`tools[*].custom.input_schema.properties: Property keys should
 * match pattern '^[a-zA-Z0-9_.-]{1,64}$'`).
 *
 * We rewrite the top-level property names when they are non-conforming and
 * keep a per-tool `sanitized → original` map so that tool calls issued by the
 * model can be reverse-mapped back to the original names before they are
 * dispatched to the MCP server.
 *
 * 日本語
 * MCP ツールの `inputSchema.properties` のキーを、API の通信形式の制約
 * `^[a-zA-Z0-9_.-]{1,64}$` を満たすようにサニタイズする。
 *
 * 一部の MCP サーバー（特に nanobanana2 のような ComfyUI 連携サーバー）は、`8:BizyAir_NanoBanana2.aspect_ratio`
 * のようにノード ID やノードクラス名を埋め込んだパラメータ名を出力する。`:` は上流 API に拒否される
 * （`tools[*].custom.input_schema.properties: Property keys should match pattern ...` というエラー）。
 *
 * 規約違反のトップレベルのプロパティ名を書き換え、ツールごとに `サニタイズ後 → 元の名前` の対応表を保持する。
 * これにより、モデルが発行したツール呼び出しの引数名を、MCP サーバーへ送る前に元の名前へ逆変換できる。
 *
 * 【補足】このファイルの役割と呼び出し元: mcp/tools/mcp-tool.ts が、ツール定義を LLM に渡す前に
 * sanitizeMcpInputSchema() でスキーマを修正し、LLM がツールを呼んだときに restoreOriginalArgKeys() で
 * 引数名を元に戻してから MCP サーバーへ送る。
 * 例: `8:aspect_ratio` → LLM には `8_aspect_ratio` と見せ、呼び出し時に `8:aspect_ratio` に戻す。
 */
import { runLogger } from '../utils/runLogger.js';

/** Pattern the upstream API enforces on `input_schema.properties` keys. （上流 API が `input_schema.properties` のキーに課すパターン） */
export const MCP_PROPERTY_KEY_PATTERN = /^[a-zA-Z0-9_.-]{1,64}$/;

/** Key-character whitelist used to rewrite individual code points. （1 文字ずつ書き換える際に使う、キーに許される文字のホワイトリスト） */
const MCP_PROPERTY_CHAR_PATTERN = /[a-zA-Z0-9_.-]/;

/** Maximum length allowed for a sanitized property key. （サニタイズ後のプロパティキーの最大長） */
const MAX_KEY_LENGTH = 64;

/**
 * Result of sanitizing one MCP tool's input schema.
 *
 * - `schema` is the (possibly rewritten) schema that is safe to send to the
 *   API. Returned as the same reference as `input` when no changes were
 *   required.
 * - `keyMap` is `null` when no rewriting occurred. Otherwise it maps
 *   `sanitized → original` for the top-level properties, ready to be used by
 *
 * 日本語
 * 1 つの MCP ツールの入力スキーマをサニタイズした結果。
 * - `schema` は API に送っても安全な（書き換えられたかもしれない）スキーマ。変更不要なら `input` と
 *   同じ参照をそのまま返す。
 * - `keyMap` は書き換えがなければ `null`。あればトップレベルのプロパティについて `サニタイズ後 → 元の名前`
 *   を対応付ける Map で、{@link restoreOriginalArgKeys} でそのまま使える。
 *   {@link restoreOriginalArgKeys}.
 */
export interface SanitizedMcpInputSchema {
  schema: unknown;
  keyMap: Map<string, string> | null;
}

/**
 * Rewrite a single property-key string so it matches the allowed pattern.
 * Does not handle uniqueness — callers are responsible for disambiguation.
 *
 * 日本語
 * 1 つのプロパティキー文字列を、許可パターンに合うよう書き換える（許可外の文字を `_` に置換し、64 文字で切る）。
 * 一意性は扱わない — 重複の解消は呼び出し側の責任。
 * 【補足】`for (const ch of key)` は UTF-16 の単位ではなくコードポイント単位で反復するので、
 * 絵文字などのサロゲートペアも 1 文字として `_` 1 つに置き換わる。
 */
function sanitizeKey(key: string): string {
  let out = '';
  for (const ch of key) {
    out += MCP_PROPERTY_CHAR_PATTERN.test(ch) ? ch : '_';
  }
  if (out.length === 0) out = '_';
  if (out.length > MAX_KEY_LENGTH) out = out.slice(0, MAX_KEY_LENGTH);
  return out;
}

/**
 * Drop `required` entries that reference properties which are not defined in
 * `properties`. Some MCP servers emit placeholder/ghost names such as
 * `//TODO: Add Field Name 0` in `required` without a matching property. Strict
 * upstreams (e.g. Moonshot/Kimi) reject the whole tool schema
 * (`required property ... is not defined in properties`), which breaks every
 * request in the session, so we prune those ghost entries defensively.
 *
 * Non-string entries are left untouched. Returns `undefined` when nothing was
 * removed so callers can preserve the original reference on the fast path.
 *
 * 日本語
 * `properties` に定義されていないプロパティを参照している `required` の要素を取り除く。一部の MCP サーバーは
 * `//TODO: Add Field Name 0` のようなプレースホルダー（幽霊）の名前を、対応するプロパティなしに `required` に
 * 入れてくる。厳格な上流 API（例: Moonshot/Kimi）はツールスキーマ全体を拒否し
 * （`required property ... is not defined in properties`）、セッション中のすべてのリクエストが失敗するため、
 * 防御的にそれらを削除する。
 *
 * 文字列でない要素はそのまま残す。何も削除しなかった場合は `undefined` を返すので、呼び出し側は
 * 高速パスで元の参照を保てる。
 */
function pruneGhostRequired(
  required: unknown,
  validNames: Set<string>,
  toolName?: string,
): unknown[] | undefined {
  if (!Array.isArray(required)) return undefined;
  const cleaned = (required as unknown[]).filter(
    (r) => typeof r !== 'string' || validNames.has(r),
  );
  if (cleaned.length === required.length) return undefined;
  if (toolName) {
    const dropped = (required as unknown[]).filter(
      (r) => typeof r === 'string' && !validNames.has(r),
    );
    runLogger.warn(
      `[McpSchemaSanitizer] Tool '${toolName}' lists ${dropped.length} ` +
        `required propert${dropped.length === 1 ? 'y' : 'ies'} not defined in ` +
        `properties (${dropped.join(', ')}); dropped before API dispatch to ` +
        `avoid strict-schema rejection.`,
    );
  }
  return cleaned;
}

/**
 * Sanitize a top-level MCP inputSchema.
 *
 * Only rewrites `properties` keys (and mirrors the same rewrites into the
 * `required` array). Nested `properties` inside array `items` / object
 * children are intentionally left alone — in practice the constraint is
 * enforced at the top level, and leaving nested structures untouched keeps
 * the reverse-map (and therefore the MCP call path) simple and correct.
 *
 * 日本語
 * トップレベルの MCP inputSchema をサニタイズする。
 *
 * 書き換えるのは `properties` のキーだけ（同じ書き換えを `required` 配列にも反映する）。配列の `items` や
 * 子オブジェクト内のネストした `properties` は意図的に触らない — 実際には制約がトップレベルにしか課されず、
 * ネスト構造をそのままにすることで逆変換（ひいては MCP 呼び出し経路）を単純かつ正しく保てるため。
 *
 * 【補足】処理の流れ:
 * 1. オブジェクトでない入力はそのまま返す
 * 2. properties が無い場合: type が object なら required の幽霊要素だけ除去する
 * 3. 高速パス: 全キーが規約どおりなら required の幽霊要素の除去だけ行う
 * 4. それ以外は 2 パスでキーを書き換え（下記コメント参照）、required も同じ対応で置き換えてから幽霊を除去
 * 5. 書き換え結果のスキーマと keyMap（サニタイズ後→元）を返す
 * 元の入力オブジェクトは変更せず、スプレッド構文 `{ ...schemaObj }` で浅いコピーを作って変更する。
 */
export function sanitizeMcpInputSchema(
  input: unknown,
  toolName?: string,
): SanitizedMcpInputSchema {
  if (!input || typeof input !== 'object') {
    return { schema: input, keyMap: null };
  }

  const schemaObj = input as Record<string, unknown>;
  const properties = schemaObj['properties'];
  if (!properties || typeof properties !== 'object') {
    if (schemaObj['type'] !== 'object') {
      return { schema: input, keyMap: null };
    }
    const cleanedRequired = pruneGhostRequired(
      schemaObj['required'],
      new Set(),
      toolName,
    );
    if (cleanedRequired !== undefined) {
      return {
        schema: { ...schemaObj, required: cleanedRequired },
        keyMap: null,
      };
    }
    return { schema: input, keyMap: null };
  }

  const propsObj = properties as Record<string, unknown>;
  const originalKeys = Object.keys(propsObj);

  // Fast path: every property key already satisfies the pattern. The only
  // remaining hazard is a `required` array that references undefined (ghost)
  // properties, which strict upstreams reject — prune those but otherwise keep
  // the original reference untouched.
  // （高速パス: すべてのプロパティキーがすでにパターンを満たしている。残る問題は、未定義（幽霊）の
  // プロパティを参照する `required` 配列だけで、厳格な上流はこれを拒否する。それは除去するが、
  // それ以外は元の参照をそのまま保つ）
  if (originalKeys.every((k) => MCP_PROPERTY_KEY_PATTERN.test(k))) {
    const cleanedRequired = pruneGhostRequired(
      schemaObj['required'],
      new Set(originalKeys),
      toolName,
    );
    if (cleanedRequired === undefined) {
      return { schema: input, keyMap: null };
    }
    return {
      schema: { ...schemaObj, required: cleanedRequired },
      keyMap: null,
    };
  }

  const newProperties: Record<string, unknown> = {};
  const sanitizedToOriginal = new Map<string, string>();
  const originalToSanitized = new Map<string, string>();
  const usedKeys = new Set<string>();

  // Pass 1: claim slots for every already-valid key so that a sanitized
  // rewrite of some other key can never silently overwrite an existing
  // valid sibling (e.g. when `foo:bar` precedes `foo_bar` in iteration
  // order, the former must yield to `foo_bar_1`).
  // （パス 1: すでに有効なキーすべての枠を先に確保する。これにより、他のキーをサニタイズした結果が
  // 既存の有効な兄弟キーを黙って上書きすることがなくなる（例: 反復順で `foo:bar` が `foo_bar` より先に来ても、
  // 前者が譲って `foo_bar_1` になる））
  for (const original of originalKeys) {
    if (MCP_PROPERTY_KEY_PATTERN.test(original)) {
      usedKeys.add(original);
    }
  }

  // Pass 2: emit properties in original iteration order, rewriting only
  // the non-conforming keys and disambiguating against `usedKeys`.
  // （パス 2: 元の反復順でプロパティを出力する。書き換えるのは規約違反のキーだけで、`usedKeys` と
  // 衝突しないよう番号を付けて区別する）
  for (const original of originalKeys) {
    let sanitized: string;
    if (MCP_PROPERTY_KEY_PATTERN.test(original)) {
      sanitized = original;
    } else {
      sanitized = sanitizeKey(original);
      if (usedKeys.has(sanitized)) {
        // Dynamic suffix budget so result never exceeds MAX_KEY_LENGTH,
        // even at extreme collision counts (`_100`, `_1000`, ...).
        // （接尾辞の長さに応じて本体を削るので、衝突回数が極端に多くても（`_100`, `_1000`, ...）
        // 結果が MAX_KEY_LENGTH を超えない）
        let suffix = 1;
        let candidate: string;
        do {
          const suffixStr = `_${suffix}`;
          const baseBudget = Math.max(0, MAX_KEY_LENGTH - suffixStr.length);
          candidate = sanitized.slice(0, baseBudget) + suffixStr;
          suffix += 1;
        } while (usedKeys.has(candidate));
        sanitized = candidate;
      }
      usedKeys.add(sanitized);
    }
    newProperties[sanitized] = propsObj[original];
    if (sanitized !== original) {
      sanitizedToOriginal.set(sanitized, original);
      originalToSanitized.set(original, sanitized);
    }
  }

  if (sanitizedToOriginal.size === 0) {
    return { schema: input, keyMap: null };
  }

  if (toolName) {
    runLogger.warn(
      `[McpSchemaSanitizer] Tool '${toolName}' has ${sanitizedToOriginal.size} ` +
        `property key(s) that violate '${MCP_PROPERTY_KEY_PATTERN.source}'; ` +
        `renamed for API dispatch and will be reverse-mapped on invoke.`,
    );
  }

  const newSchema: Record<string, unknown> = {
    ...schemaObj,
    properties: newProperties,
  };

  const required = schemaObj['required'];
  if (Array.isArray(required)) {
    const validNames = new Set(Object.keys(newProperties));
    const mapped = (required as unknown[]).map((r) =>
      typeof r === 'string' ? (originalToSanitized.get(r) ?? r) : r,
    );
    newSchema['required'] =
      pruneGhostRequired(mapped, validNames, toolName) ?? mapped;
  }

  return { schema: newSchema, keyMap: sanitizedToOriginal };
}

/**
 * Reverse-map the top-level argument keys produced by the model back to the
 * original MCP property names before dispatching to the MCP server.
 *
 * Returns the same reference as `args` when no rewriting is needed.
 *
 * 日本語
 * モデルが生成したトップレベルの引数キーを、MCP サーバーへ送る前に元の MCP プロパティ名へ逆変換する。
 *
 * 書き換えが不要なら `args` と同じ参照を返す。
 */
export function restoreOriginalArgKeys(
  args: Record<string, unknown> | undefined,
  keyMap: Map<string, string> | null | undefined,
): Record<string, unknown> | undefined {
  if (!args || !keyMap || keyMap.size === 0) return args;

  // Skip the rebuild when no sanitized key appears in the args.
  // （引数にサニタイズ済みのキーが 1 つも無ければ、作り直しを省略する）
  let needsRewrite = false;
  for (const k of Object.keys(args)) {
    if (keyMap.has(k)) {
      needsRewrite = true;
      break;
    }
  }
  if (!needsRewrite) return args;

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const original = keyMap.get(key);
    result[original ?? key] = value;
  }
  return result;
}
