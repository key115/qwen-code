/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { canonicalToolName } from './tool-names.js';

// 【補足】このファイルの役割: ツール呼び出し（ツール名 + 引数）の「同一性キー」を作る。
// モデルが同じツール呼び出しを繰り返す（ループに陥る）のを検出するため、
// packages/core/src/core/toolCallIdUtils.ts（プロバイダーの重複ツール呼び出し再送の検出）と
// packages/core/src/permissions/autoMode.ts（自動承認モードの繰り返し判定）から使われる。
// 引数の順序差やツール名の旧エイリアス差を吸収し、SHA-256 の固定長ダイジェストにする。

/**
 * Recursively canonicalizes a JSON-compatible value for stable hashing: object
 * keys are sorted (so property insertion order does not change the identity)
 * while array order is preserved. Used by getToolCallRepeatKey so two
 * semantically identical tool-call arguments that differ only in field order
 * hash to the same key — otherwise a stuck model could evade the repeat
 * guards just by reordering fields.
 *
 * 日本語
 * JSON 互換の値を、安定したハッシュ計算のために再帰的に正規化（canonicalize）する。
 * オブジェクトのキーはソートし（プロパティの挿入順で同一性が変わらないように）、
 * 配列の順序は保持する。getToolCallRepeatKey から使われ、フィールド順だけが異なる
 * 意味的に同一なツール呼び出し引数が同じキーになるようにする。そうしないと、
 * 行き詰まったモデルがフィールドを並べ替えるだけで繰り返し検出ガードをすり抜けてしまう。
 */
function canonicalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForHash);
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    // Null prototype so a literal '__proto__' own key (JSON.parse preserves
    // it) becomes a plain data property instead of routing through the
    // inherited setter and vanishing — two args differing only in
    // '__proto__' must not collide on the same repeat key.
    //
    // 日本語
    // プロトタイプを null にすることで、リテラルの '__proto__' という自前キー（JSON.parse は保持する）が
    // 継承されたセッター経由で処理されて消えることなく、普通のデータプロパティになる。
    // '__proto__' だけが異なる 2 つの引数が同じ繰り返しキーに衝突してはならないため。
    // 【補足】通常の `{}` は Object.prototype を継承しており、`obj['__proto__'] = x` は
    // プロトタイプの差し替えとして扱われる。Object.create(null) はそれを避ける（Java にはない JS 特有の罠）。
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(source).sort()) {
      sorted[key] = canonicalizeForHash(source[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Stable identity of a (tool, args) call for repeat tracking: a sha256 over
 * the canonicalized name and args (legacy aliases resolved, sorted object
 * keys, preserved array order), so identical calls that differ only in
 * field order — or in a legacy alias such as `task` vs `agent` — hash to
 * the same key, and large payloads (e.g. write_file content) are retained
 * as a fixed-size digest rather than the raw JSON. Shared by the duplicate
 * provider tool-call replay detection and auto mode, so every caller keys
 * repeats the same way.
 *
 * 日本語
 * 繰り返し追跡用の (ツール, 引数) 呼び出しの安定した識別子。正規化したツール名と引数
 * （旧エイリアスを解決し、オブジェクトキーをソートし、配列順序は保持）に対する sha256 で、
 * フィールド順だけ、あるいは `task` と `agent` のような旧エイリアスだけが異なる同一の呼び出しは
 * 同じキーになる。また大きなペイロード（例: write_file の content）は生の JSON ではなく
 * 固定長のダイジェストとして保持される。プロバイダーの重複ツール呼び出し再送検出と
 * 自動モード（auto mode）で共有され、すべての呼び出し元が同じ方法で繰り返しをキー付けする。
 * 【補足】キー文字列は `<正規化ツール名>:<正規化引数JSON>` の形式で、そのハッシュ（16 進文字列）を返す。
 */
export function getToolCallRepeatKey(toolName: string, args: unknown): string {
  const argsString = JSON.stringify(canonicalizeForHash(args));
  const keyString = `${canonicalToolName(toolName)}:${argsString}`;
  return createHash('sha256').update(keyString).digest('hex');
}
