/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PermissionUpdate } from '../tool-checkers/checker-reasons.js';

// 【補足】このファイルの役割:
// シェルコマンドの許可ルール（例: settings の permissions に書く "Bash(npm:*)" の括弧内 "npm:*"）を
// 解析・照合し、「常に許可（Always Allow）」用のルール提案を生成する。
// - parsePermissionRule(): ルール文字列を exact / prefix / wildcard の 3 種類に分類
// - matchWildcardPattern(): `*` を含むルールとコマンドの照合（正規表現に変換）
// - suggestionFor*(): ユーザーに提示する許可ルール追加案（PermissionUpdate）を作る
// 主な利用元: shellPermissions.ts、powerShellPermissions.ts、permissions/manager/tool-check.ts、hooks/hookPlanner.ts。
// `import type` は型だけを読み込む構文で、コンパイル後の JS には残らない（Java の import と違い実行時依存が生まれない）。

// ============================================================================
// Constants
// （定数の定義）
// ============================================================================

// Null-byte sentinel placeholders for wildcard pattern escaping — module-level
// so the RegExp objects are compiled once instead of per permission check.
// ワイルドカードパターンのエスケープ処理に使う、NUL 文字（\x00）で囲んだ番兵（sentinel）プレースホルダー。
// 権限チェックのたびではなく一度だけ RegExp をコンパイルするため、モジュールレベルに置いている。
// 【補足】`\*`（リテラルの星）や `\\`（リテラルのバックスラッシュ）を一時的にこの文字列へ退避し、
// `*` → `.*` 変換の対象から外す。通常のコマンドに NUL 文字は現れないので衝突しない前提。
const ESCAPED_STAR_PLACEHOLDER = '\x00ESCAPED_STAR\x00';
const ESCAPED_BACKSLASH_PLACEHOLDER = '\x00ESCAPED_BACKSLASH\x00';
const ESCAPED_STAR_PLACEHOLDER_RE = new RegExp(ESCAPED_STAR_PLACEHOLDER, 'g');
const ESCAPED_BACKSLASH_PLACEHOLDER_RE = new RegExp(
  ESCAPED_BACKSLASH_PLACEHOLDER,
  'g',
);

// ============================================================================
// Types
// （型定義）
// ============================================================================

/**
 * Parsed permission rule discriminated union.
 * A shell permission rule can be one of three types:
 * - exact: matches a command verbatim
 * - prefix: matches commands starting with a prefix (legacy :* syntax)
 * - wildcard: matches using glob-style * wildcards
 *
 * 日本語
 * 解析済みの権限ルールを表す判別可能なユニオン型（discriminated union）。
 * シェルの権限ルールは次の 3 種類のいずれか:
 * - exact: コマンドと完全一致
 * - prefix: 指定の接頭辞で始まるコマンドに一致（旧来の `:*` 構文）
 * - wildcard: glob 風の `*` ワイルドカードで照合
 *
 * 【補足】`type` フィールドの値で型が絞り込まれる（`if (rule.type === 'prefix') rule.prefix` が型安全に書ける）。
 * Java なら sealed interface + record 3 種に相当する。
 */
export type ShellPermissionRule =
  | {
      type: 'exact';
      command: string;
    }
  | {
      type: 'prefix';
      prefix: string;
    }
  | {
      type: 'wildcard';
      pattern: string;
    };

// ============================================================================
// Rule Parsing
// （ルールの解析）
// ============================================================================

/**
 * Extract prefix from legacy :* syntax (e.g., "npm:*" -> "npm")
 * This is maintained for backwards compatibility.
 *
 * 日本語
 * 旧来の `:*` 構文から接頭辞を取り出す（例: "npm:*" → "npm"）。後方互換のために残している。
 * 【補足】`:*` で終わらなければ null。`match?.[1] ?? null` は「一致しなければ undefined → null」の意味
 * （`?.` はオプショナルチェーン、`??` は null/undefined のときだけ右辺を使う演算子）。
 */
export function permissionRuleExtractPrefix(
  permissionRule: string,
): string | null {
  const match = permissionRule.match(/^(.+):\*$/);
  return match?.[1] ?? null;
}

/**
 * Check if a pattern contains unescaped wildcards (not legacy :* syntax).
 * Returns true if the pattern contains * that are not escaped with \ or part of :* at the end.
 *
 * 日本語
 * パターンがエスケープされていないワイルドカードを含むか調べる（旧来の `:*` 構文は除く）。
 * `\` でエスケープされておらず、末尾の `:*` の一部でもない `*` があれば true を返す。
 */
export function hasWildcards(pattern: string): boolean {
  // If it ends with :*, it's legacy prefix syntax, not wildcard
  // `:*` で終わるなら旧来の接頭辞構文であり、ワイルドカードではない
  if (pattern.endsWith(':*')) {
    return false;
  }
  // Check for unescaped * anywhere in the pattern
  // An asterisk is unescaped if it's not preceded by a backslash,
  // or if it's preceded by an even number of backslashes (escaped backslashes)
  // パターン中のどこかにエスケープされていない `*` があるか調べる。
  // 直前にバックスラッシュが無い、または偶数個（エスケープされたバックスラッシュ）続く場合、その `*` はエスケープされていない。
  // 【補足】例: `a\*` は奇数個（1 個）なのでリテラルの星、`a\\*` は偶数個（2 個）なので `\` + ワイルドカード。
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '*') {
      // Count backslashes before this asterisk
      // この `*` の直前に続くバックスラッシュの数を数える
      let backslashCount = 0;
      let j = i - 1;
      while (j >= 0 && pattern[j] === '\\') {
        backslashCount++;
        j--;
      }
      // If even number of backslashes (including 0), the asterisk is unescaped
      // バックスラッシュが偶数個（0 個を含む）なら、この `*` はエスケープされていない
      if (backslashCount % 2 === 0) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Parse a permission rule string into a structured rule object.
 *
 * Priority:
 * 1. Legacy prefix syntax (:*) — e.g., "npm:*" → prefix rule
 * 2. Wildcard syntax (*) — e.g., "npm * --save" → wildcard rule
 * 3. Exact match — everything else
 *
 * 日本語
 * 権限ルール文字列を構造化されたルールオブジェクトに変換する。
 *
 * 判定の優先順位:
 * 1. 旧来の接頭辞構文（`:*`）— 例: "npm:*" → prefix ルール
 * 2. ワイルドカード構文（`*`）— 例: "npm * --save" → wildcard ルール
 * 3. 完全一致 — それ以外すべて
 */
export function parsePermissionRule(
  permissionRule: string,
): ShellPermissionRule {
  // Check for legacy :* prefix syntax first (backwards compatibility)
  // まず旧来の `:*` 接頭辞構文かを確認する（後方互換）
  const prefix = permissionRuleExtractPrefix(permissionRule);
  if (prefix !== null) {
    return {
      type: 'prefix',
      prefix,
    };
  }

  // Check for new wildcard syntax (contains * but not :* at end)
  // 次に新しいワイルドカード構文か確認する（`*` を含むが末尾が `:*` ではない）
  if (hasWildcards(permissionRule)) {
    return {
      type: 'wildcard',
      pattern: permissionRule,
    };
  }

  // Otherwise, it's an exact match
  // どちらでもなければ完全一致ルール
  return {
    type: 'exact',
    command: permissionRule,
  };
}

// ============================================================================
// Wildcard Matching
// （ワイルドカード照合）
// ============================================================================

/**
 * Match a command against a wildcard pattern.
 * Wildcards (*) match any sequence of characters.
 * Use \* to match a literal asterisk character.
 * Use \\ to match a literal backslash.
 *
 *
 * 日本語
 * コマンドをワイルドカードパターンと照合する。
 * `*` は任意の文字列に一致する。リテラルの星には `\*`、リテラルのバックスラッシュには `\\` を使う。
 *
 * 【補足】処理手順:
 *   1. `\*` と `\\` を NUL 番兵プレースホルダーに退避
 *   2. 正規表現の特殊文字をエスケープ（`*` は除く）
 *   3. 残った `*` を `.*` に変換
 *   4. プレースホルダーを正規表現リテラル `\*` / `\\` に戻す
 *   5. 末尾が「空白 + 唯一のワイルドカード」なら省略可能にする（`git *` が素の `git` にも一致）
 *   6. `^...$` で全体一致の正規表現を作り、照合する
 * caseInsensitive は PowerShell のように大文字小文字を区別しないシェル向け【推測】。
 *
 * @param pattern - The permission rule pattern with wildcards （ワイルドカードを含む権限ルールのパターン）
 * @param command - The command to match against （照合対象のコマンド）
 * @param caseInsensitive - Whether to match case-insensitively （大文字小文字を区別せず照合するか）
 * @returns true if the command matches the pattern （コマンドがパターンに一致すれば true）
 */
export function matchWildcardPattern(
  pattern: string,
  command: string,
  caseInsensitive = false,
): boolean {
  // Trim leading/trailing whitespace from pattern
  // パターン前後の空白を除去する
  const trimmedPattern = pattern.trim();

  // Process the pattern to handle escape sequences: \* and \\
  // エスケープシーケンス `\*` と `\\` を処理する
  let processed = '';
  let i = 0;

  while (i < trimmedPattern.length) {
    const char = trimmedPattern[i];

    // Handle escape sequences
    // エスケープシーケンスの処理
    if (char === '\\' && i + 1 < trimmedPattern.length) {
      const nextChar = trimmedPattern[i + 1];
      if (nextChar === '*') {
        // \* -> literal asterisk placeholder
        // `\*` → リテラルの星を表すプレースホルダー
        processed += ESCAPED_STAR_PLACEHOLDER;
        i += 2;
        continue;
      } else if (nextChar === '\\') {
        // \\ -> literal backslash placeholder
        // `\\` → リテラルのバックスラッシュを表すプレースホルダー
        processed += ESCAPED_BACKSLASH_PLACEHOLDER;
        i += 2;
        continue;
      }
    }

    processed += char;
    i++;
  }

  // Escape regex special characters except *
  // `*` 以外の正規表現の特殊文字をエスケープする
  const escaped = processed.replace(/[.+?^${}()|[\]\\'"]/g, '\\$&');

  // Convert unescaped * to .* for wildcard matching
  // エスケープされていない `*` をワイルドカード照合用に `.*` へ変換する
  const withWildcards = escaped.replace(/\*/g, '.*');

  // Convert placeholders back to escaped regex literals
  // プレースホルダーをエスケープ済みの正規表現リテラルに戻す
  let regexPattern = withWildcards
    .replace(ESCAPED_STAR_PLACEHOLDER_RE, '\\*')
    .replace(ESCAPED_BACKSLASH_PLACEHOLDER_RE, '\\\\');

  // When a pattern ends with ' *' (space + unescaped wildcard) AND the trailing
  // wildcard is the ONLY unescaped wildcard, make the trailing space-and-args
  // optional so 'git *' matches both 'git add' and bare 'git'.
  // This aligns wildcard matching with prefix rule semantics (git:*).
  // Multi-wildcard patterns like '* run *' are excluded — making the last
  // wildcard optional would incorrectly match 'npm run' (no trailing arg).
  //
  // 日本語
  // パターンが ' *'（空白 + エスケープされていないワイルドカード）で終わり、かつ末尾のワイルドカードが
  // 唯一のワイルドカードである場合、末尾の「空白と引数」を省略可能にする。これで 'git *' が 'git add' にも
  // 素の 'git' にも一致する。prefix ルール（git:*）の意味と揃えるため。
  // '* run *' のような複数ワイルドカードのパターンは対象外。最後を省略可能にすると、引数なしの
  // 'npm run' に誤って一致してしまうため。
  const unescapedStarCount = (processed.match(/\*/g) || []).length;
  if (regexPattern.endsWith(' .*') && unescapedStarCount === 1) {
    regexPattern = regexPattern.slice(0, -3) + '( .*)?';
  }

  // Create regex that matches the entire string.
  // The 's' (dotAll) flag makes '.' match newlines, so wildcards match
  // commands containing embedded newlines.
  // 文字列全体に一致する正規表現を作る。
  // 's'（dotAll）フラグで '.' が改行にも一致するため、改行を含むコマンドにもワイルドカードが一致する。
  const flags = 's' + (caseInsensitive ? 'i' : '');
  const regex = new RegExp(`^${regexPattern}$`, flags);

  return regex.test(command);
}

// ============================================================================
// Suggestion Generators
// （許可ルール提案の生成）
// ============================================================================

/**
 * Generate permission update suggestion for an exact command match.
 * Used when the pipeline wants to suggest "Always Allow" for a specific command.
 *
 * 日本語
 * コマンド完全一致の許可ルール追加提案（PermissionUpdate）を生成する。
 * 権限判定パイプラインが、特定コマンドについて「常に許可」を提案したいときに使う。
 * 【補足】destination は保存先で、userSettings / projectSettings / localSettings / session の 4 種がある
 * （permissions/permission-update-schema.ts）。ここでは localSettings（ローカル設定）に保存する案を出す。
 */
export function suggestionForExactCommand(
  toolName: string,
  command: string,
): PermissionUpdate[] {
  return [
    {
      type: 'addRules',
      rules: [
        {
          toolName,
          ruleContent: command,
        },
      ],
      behavior: 'allow',
      destination: 'localSettings',
    },
  ];
}

/** Exact-command suggestion, or none when the command cannot be a literal rule. */
// 完全一致ルールの提案を返す。コマンドがリテラルなルールとして表現できない場合は空配列（提案なし）。
export function suggestionForLiteralCommand(
  toolName: string,
  command: string,
): PermissionUpdate[] {
  // The shared rule format treats stars as wildcards, even inside quotes.
  // 共通のルール形式では、引用符内であっても `*` をワイルドカードとして扱ってしまう。
  // 【補足】`echo '*'` を完全一致ルールにすると「echo + 任意文字列」を許可するルールになり過剰許可になる。
  // 改行（\r, \n）を含むコマンドもルール 1 行として保存できないため提案しない。
  if (/[*\r\n]/u.test(command)) return [];
  return suggestionForExactCommand(toolName, command);
}

/**
 * Generate permission update suggestion for a prefix match.
 * Used when the pipeline wants to suggest "Always Allow" for a command prefix.
 *
 * 日本語
 * 接頭辞一致の許可ルール追加提案を生成する（`<prefix>:*` 形式）。
 * 権限判定パイプラインが、コマンドの接頭辞について「常に許可」を提案したいときに使う。
 */
export function suggestionForPrefix(
  toolName: string,
  prefix: string,
): PermissionUpdate[] {
  return [
    {
      type: 'addRules',
      rules: [
        {
          toolName,
          ruleContent: `${prefix}:*`,
        },
      ],
      behavior: 'allow',
      destination: 'localSettings',
    },
  ];
}
