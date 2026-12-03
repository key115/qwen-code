/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Mature flag parser and single-command validation API.
 *
 * Extracted from the monolithic shellReadOnlyValidation.ts to provide a
 * focused, well-tested module for:
 * - Flag parsing with support for bundled flags, attached numerics, git
 *   numeric shorthands, and inline values
 * - Single-command read-only validation via allowlist + regex fallback
 *
 * 日本語
 * 成熟したフラグ（オプション）パーサーと、単一コマンドの検証 API。
 *
 * 巨大だった shellReadOnlyValidation.ts から切り出し、次の機能に絞った、よくテストされたモジュール:
 * - フラグ解析。まとめ書きフラグ（-la）、数値の直結（-A20）、git の数値短縮形（-5）、
 *   インライン値（--flag=value）に対応
 * - 単一コマンドの読み取り専用判定（許可リスト allowlist + 正規表現によるフォールバック）
 */

// 【補足】このファイルの役割:
// 「このコマンドは読み取り専用（ファイルやシステムを変更しない）か？」を、演算子を含まない
// 単一コマンドについて判定する。読み取り専用なら、ユーザー確認なしで自動実行が許可されうる。
// - 主な呼び出し元: shellReadOnlyValidation.ts（複合コマンドを分割した後、各サブコマンドを
//   isSingleCommandReadOnly() で判定）、powerShellReadOnlyValidation.ts（外部コマンドの
//   フラグ検証に validateFlags を流用）。
// - 判定データ: shellReadOnlyCommandConfigs.ts の ALLOWLIST_INDEX（コマンド名 → 許可フラグ表）と
//   SIMPLE_READONLY_REGEXES（単純コマンド用の正規表現）。
// - 方針は「許可リストに載っていて、全フラグが安全と分かるものだけ true」。分からなければ false
//   （＝ユーザーに確認を求める）という安全側（fail-closed）の設計。

import { parse, type ParseEntry } from 'shell-quote';
import {
  ALLOWLIST_INDEX,
  SIMPLE_READONLY_REGEXES,
} from './shellReadOnlyCommandConfigs.js';
import { validateReadOnlyBuiltin } from './shellBuiltinValidation.js';
import { containsUnquotedExpansion } from './shellStringAnalysis.js';

// ============================================================================
// Types
// （型定義）
// ============================================================================

/**
 * Types of flag arguments:
 * - 'none': flag takes no argument (-v, --verbose)
 * - 'number': flag takes a numeric argument (-n 5, --count=3)
 * - 'string': flag takes a string argument (--format=json)
 * - 'char': flag takes a single-character argument (-t x)
 * - '{}': flag takes a brace-delimited argument (awk -v 'x={1}')
 * - 'EOF': flag consumes everything to end-of-line (used for trailing args)
 *
 * 日本語
 * フラグが取る引数の種類:
 * - 'none': 引数を取らない（-v, --verbose）
 * - 'number': 数値の引数を取る（-n 5, --count=3）
 * - 'string': 文字列の引数を取る（--format=json）
 * - 'char': 1 文字の引数を取る（-t x）
 * - '{}': 波括弧で囲まれた引数を取る（awk -v 'x={1}'）
 * - 'EOF': 行末までのすべてを消費する（末尾の引数用）
 * 【補足】TypeScript の文字列リテラルのユニオン型。Java の enum に近いが、値は単なる文字列。
 */
export type FlagArgType = 'none' | 'number' | 'string' | 'char' | '{}' | 'EOF';

/**
 * Configuration for a read-only command in the whitelist.
 * （許可リストに登録された読み取り専用コマンド 1 件分の設定。
 *   実データは shellReadOnlyCommandConfigs.ts にある）
 */
export interface CommandReadOnlySpec {
  /** Map of allowed flags to their argument types （許可するフラグ → その引数の種類 の対応表） */
  safeFlags: Record<string, FlagArgType>;
  /**
   * Custom validation callback for complex commands.
   * Returns true if the command is DANGEROUS (should NOT be auto-allowed).
   *
   * 日本語
   * 複雑なコマンド向けの独自検証コールバック。
   * コマンドが危険（自動許可すべきでない）なら true を返す。戻り値の向きに注意。
   */
  additionalIsDangerousCallback?: (
    rawCommand: string,
    args: string[],
  ) => boolean;
  /**
   * When false, the tool does NOT respect POSIX `--` end-of-options.
   * Defaults to true.
   *
   * 日本語
   * false の場合、そのツールは POSIX の `--`（オプション終了の印）を尊重しない。
   * 省略時は true。【補足】false のツールでは `--` 以降も引き続きフラグとして検査する。
   */
  respectsDoubleDash?: boolean;
}

// ============================================================================
// Flag validation (mature parser)
// （フラグ検証: 成熟したパーサー）
// ============================================================================

/**
 * Validates that all flags in a token array are in the safe set.
 * Returns true if all flags are safe, false otherwise.
 *
 * Enhanced behaviors:
 * - `--flag=value` and `--flag value` forms
 * - `--flag=` (empty inline value) handling per type
 * - Git numeric shorthand (-5 → -n 5) when commandName starts with 'git'
 * - Attached numeric for grep/rg short flags (-A20, -B10)
 * - Bundled short flags with strict rejection if any takes args
 * - `--` stops flag parsing (when respectsDoubleDash !== false)
 * - String args starting with `-` rejected (except --sort reverse keys)
 * - All positional args allowed (path validation done separately)
 *
 * 日本語
 * トークン配列中のすべてのフラグが安全な集合（config.safeFlags）に含まれるかを検証する。
 * すべて安全なら true、そうでなければ false。
 *
 * 拡張された挙動:
 * - `--flag=value` 形式と `--flag value` 形式の両方
 * - `--flag=`（空のインライン値）を型ごとに処理
 * - commandName が 'git' で始まる場合の git 数値短縮形（-5 → -n 5）
 * - grep/rg の短いフラグへの数値直結（-A20, -B10）
 * - まとめ書きの短いフラグ（-la）。どれか 1 つでも引数を取るなら厳格に拒否
 * - `--` でフラグ解析を終了（respectsDoubleDash !== false の場合）
 * - `-` で始まる文字列引数は拒否（--sort の逆順キーは例外）
 * - 位置引数（positional argument）はすべて許可（パスの検証は別の場所で行う）
 *
 * @param startIndex 【補足】コマンド名部分（例: `git log` なら 2 トークン）の直後の位置。
 * @param options 【補足】commandName は git 数値短縮形の判定にのみ使う。
 */
export function validateFlags(
  tokens: string[],
  startIndex: number,
  config: CommandReadOnlySpec,
  options?: { commandName?: string },
): boolean {
  const respectsDoubleDash = config.respectsDoubleDash !== false;
  const commandName = options?.commandName ?? '';
  let i = startIndex;

  while (i < tokens.length) {
    const token = tokens[i];

    // After -- everything is a positional (safe for read-only commands)
    // -- 以降はすべて位置引数（読み取り専用コマンドなら安全）
    if (token === '--' && respectsDoubleDash) {
      // Remaining tokens are all positionals — safe
      // 残りのトークンはすべて位置引数なので安全
      break;
    }

    // Long flag with = value (--flag=value or --flag=)
    // = 付きのロングフラグ（--flag=value または --flag=）
    if (token.startsWith('--') && token.includes('=')) {
      const eqIndex = token.indexOf('=');
      const flag = token.slice(0, eqIndex);
      const argType = config.safeFlags[flag];
      if (argType === undefined) return false; // Unknown flag （未知のフラグ）
      // Value is inline — regardless of type, the value is consumed within
      // the token itself. We do NOT consume the next token.
      // 値はインライン。型に関わらず値はこのトークン内で消費されるので、次のトークンは消費しない。
      i++;
      continue;
    }

    // Long flag without = value
    // = なしのロングフラグ
    if (token.startsWith('--')) {
      const argType = config.safeFlags[token];
      if (argType === undefined) return false; // Unknown flag （未知のフラグ）
      if (argType !== 'none') {
        // Flag takes an argument - consume next token
        // 引数を取るフラグなので次のトークンを消費する
        i++;
        if (i >= tokens.length) return false; // Missing argument （引数が欠けている）
        const argValue = tokens[i];
        if (argType === 'number' && !/^-?\d+$/.test(argValue)) return false;
        // SECURITY: reject string args starting with '-' to prevent confusion
        // like `--output -o` where -o might look like another flag.
        // Exception: --sort allows reverse sort keys like `-refname`
        // セキュリティ: `-` で始まる文字列引数は拒否する。`--output -o` のように、
        // -o が別のフラグに見えて解釈が食い違う事態を防ぐため。
        // 例外: --sort は `-refname` のような逆順ソートキーを許可する。
        if (
          argType === 'string' &&
          argValue.startsWith('-') &&
          token !== '--sort'
        ) {
          return false;
        }
      }
      i++;
      continue;
    }

    // Short flag handling
    // 短いフラグ（-x 形式）の処理
    if (token.startsWith('-') && token.length > 1) {
      // Git numeric shorthand: -5 means -n 5
      // When commandName starts with 'git' and -n is in safeFlags with type 'number',
      // bare `-\d+` tokens are accepted
      // git の数値短縮形: -5 は -n 5 の意味。
      // commandName が 'git' で始まり、safeFlags に -n が 'number' 型で登録されていれば、
      // 素の `-\d+` トークンを受け付ける。
      if (
        commandName.startsWith('git') &&
        /^-\d+$/.test(token) &&
        config.safeFlags['-n'] === 'number'
      ) {
        i++;
        continue;
      }

      // Single short flag (exactly 2 chars, e.g., -v, -n)
      // 単独の短いフラグ（ちょうど 2 文字。例: -v, -n）
      if (token.length === 2) {
        const argType = config.safeFlags[token];
        if (argType === undefined) return false;
        if (argType !== 'none') {
          // Flag takes an argument - consume next token
          // 引数を取るフラグなので次のトークンを消費する
          i++;
          if (i >= tokens.length) return false;
          const argValue = tokens[i];
          if (argType === 'number' && !/^-?\d+$/.test(argValue)) return false;
          if (argType === 'char' && argValue.length !== 1) return false;
          // SECURITY: reject string/char args starting with '-'
          // セキュリティ: `-` で始まる string/char 引数は拒否する
          if (
            (argType === 'string' || argType === 'char') &&
            argValue.startsWith('-')
          ) {
            return false;
          }
        }
        i++;
        continue;
      }

      // Token is longer than 2 chars and starts with '-' (not '--')
      // Check for attached value: -A20, -B10, -k2,2, etc.
      // 2 文字より長く `-` で始まる（`--` ではない）トークン。
      // 値が直結しているか（-A20, -B10, -k2,2 など）を確認する。
      const shortFlag = token.slice(0, 2);
      const remainder = token.slice(2);
      const shortFlagType = config.safeFlags[shortFlag];
      if (shortFlagType === 'number' && /^\d+$/.test(remainder)) {
        // Attached numeric value — accepted (e.g., -A20 for grep)
        // 数値の直結 — 受け付ける（例: grep の -A20）
        i++;
        continue;
      }
      if (shortFlagType === 'string' || shortFlagType === 'char') {
        // Attached string/char value — accepted (e.g., -k2,2 for sort)
        // SECURITY: reject if attached value starts with '-' (same as separated)
        // 文字列 / 1 文字の直結 — 受け付ける（例: sort の -k2,2）
        // セキュリティ: 直結値が `-` で始まる場合は拒否（分離形と同じ扱い）。
        // 【補足】ここで拒否条件に当たっても即 false にはせず、下の複合フラグ / まとめ書き判定に進む。
        if (!remainder.startsWith('-')) {
          i++;
          continue;
        }
      }

      // Try as a registered compound flag (e.g., -vv if explicitly in safeFlags)
      // 登録済みの複合フラグとして試す（例: safeFlags に明示的にある -vv）
      if (config.safeFlags[token] !== undefined) {
        const argType = config.safeFlags[token];
        if (argType !== 'none') {
          i++;
          if (i >= tokens.length) return false;
          const argValue = tokens[i];
          if (argType === 'number' && !/^-?\d+$/.test(argValue)) return false;
        }
        i++;
        continue;
      }

      // Bundled flags: check each char individually (e.g., -la → -l -a)
      // STRICT: If ANY flag in the bundle is not 'none' type, reject the ENTIRE bundle
      // まとめ書きフラグ: 1 文字ずつ個別に確認する（例: -la → -l -a）
      // 厳格: まとめの中に 'none' 型でないフラグが 1 つでもあれば、まとめ全体を拒否する。
      // 【補足】`-fo out` のように引数がどこに属するか曖昧になるのを避けるため。
      let allValid = true;
      for (let j = 1; j < token.length; j++) {
        const bundledFlag = `-${token[j]}`;
        const argType = config.safeFlags[bundledFlag];
        if (argType === undefined) {
          allValid = false;
          break;
        }
        if (argType !== 'none') {
          // A flag in the bundle takes an argument → reject entire bundle
          // まとめ中のフラグが引数を取る → まとめ全体を拒否
          allValid = false;
          break;
        }
      }
      if (!allValid) {
        return false;
      }
      i++;
      continue;
    }

    // Positional argument - allowed (read-only commands read paths)
    // 位置引数 — 許可（読み取り専用コマンドはパスを読むだけ）
    i++;
  }

  return true;
}

// ============================================================================
// Internal: Flag-parsing-based validation
// （内部: フラグ解析ベースの検証）
// ============================================================================

/**
 * Validates a single command using the ALLOWLIST_INDEX (flag-based parsing).
 * `matched: false` delegates only commands outside this validator's domain to
 * the narrow regex fallback. Parsed builtins and indexed commands are always
 * terminal, including unsafe results.
 *
 * 日本語
 * ALLOWLIST_INDEX を使い（フラグ解析ベースで）単一コマンドを検証する。
 * `matched: false` は、このバリデータの担当範囲外のコマンドだけを限定的な正規表現フォールバックに委ねる。
 * パース済みの builtin と、インデックスに登録されたコマンドの判定は、危険という結果も含めて
 * 常に最終判定となる（正規表現側で覆されない）。
 *
 * 【補足】処理の流れ:
 * 1. バッククォート、grep/rg での `\n`/`\r` を拒否
 * 2. shell-quote ライブラリでトークン化（演算子が出たら単純コマンドではないので拒否）
 * 3. `$` を含む引数を拒否
 * 4. echo/printf などの builtin は shellBuiltinValidation.ts で判定
 * 5. ALLOWLIST_INDEX から最長一致する設定を探す（例: `git log` は `git` より優先）
 * 6. ブレース展開を拒否 → validateFlags でフラグ検証 → 独自コールバックで最終確認
 */
function validateCommandViaFlagParsing(command: string): {
  matched: boolean;
  readOnly?: boolean;
} {
  // Block backticks in raw command (command substitution)
  // 生のコマンド中のバッククォート（コマンド置換）を拒否
  if (/`/.test(command)) return { matched: true, readOnly: false };

  // For grep/rg: reject \n or \r in command (could inject newlines)
  // grep/rg 用: コマンド中の \n や \r を拒否（改行を注入される可能性がある）
  if (/\\[nr]/.test(command)) {
    // Only block for grep/rg commands
    // grep/rg コマンドの場合だけ拒否する
    const trimmed = command.trimStart();
    if (
      trimmed.startsWith('grep') ||
      trimmed.startsWith('rg') ||
      /\bgrep\b/.test(trimmed) ||
      /\brg\b/.test(trimmed)
    ) {
      return { matched: true, readOnly: false };
    }
  }

  // Parse command tokens using shell-quote
  // shell-quote でコマンドをトークンに分解する
  // 【補足】第 2 引数の env コールバックで、$VAR を展開せず `$VAR` という文字列のまま残す。
  let parsed: ParseEntry[];
  try {
    parsed = parse(command, (env) => `$${env}`);
  } catch {
    return { matched: true, readOnly: false };
  }

  // Convert non-string tokens (globs, operators) to strings
  // 文字列以外のトークン（glob、演算子）を文字列に変換する
  const tokens: string[] = [];
  for (const entry of parsed) {
    if (typeof entry === 'string') {
      tokens.push(entry);
    } else if (typeof entry === 'object' && entry !== null && 'op' in entry) {
      // Operators (|, >, etc.) - not a simple command → reject
      // 演算子（|, > など）— 単純コマンドではないので拒否
      return { matched: true, readOnly: false };
    } else if (
      typeof entry === 'object' &&
      entry !== null &&
      'pattern' in entry
    ) {
      // Glob - treat as string
      // glob — 文字列として扱う
      tokens.push((entry as { pattern: string }).pattern);
    } else {
      return { matched: true, readOnly: false };
    }
  }

  if (tokens.length === 0) return { matched: true, readOnly: false };

  // SECURITY: Reject any argument containing a variable marker. shell-quote's
  // env callback preserves both quoted and unquoted variables as `$NAME`, so
  // this also catches expansions hidden inside quotes before builtin handling.
  // セキュリティ: 変数の印（$）を含む引数はすべて拒否する。shell-quote の env コールバックは
  // クォートの内外を問わず変数を `$NAME` として残すので、builtin 処理の前に、
  // クォート内に隠れた展開もここで捕まえられる。
  for (let k = 1; k < tokens.length; k++) {
    if (tokens[k]?.includes('$')) {
      return { matched: true, readOnly: false };
    }
  }

  // Builtins need semantic validation because they do not necessarily map to
  // an external executable allowlist entry. Structural shell features have
  // already been rejected by the caller and parser at this point.
  // builtin は外部実行ファイルの許可リストに対応するとは限らないため、引数の意味まで見る検証が必要。
  // シェルの構造的な機能（リダイレクト等）は、この時点で呼び出し側とパーサーによって拒否済み。
  const builtinResult = validateReadOnlyBuiltin(tokens);
  if (builtinResult.matched) {
    return builtinResult;
  }

  // Find matching command configuration using pre-built index
  // 事前構築済みのインデックスから一致するコマンド設定を探す
  let commandConfig: CommandReadOnlySpec | undefined;
  let commandTokens = 0;
  let keyTokensMatched: string[] = [];

  const candidates = ALLOWLIST_INDEX.get(tokens[0]);
  if (!candidates) return { matched: false };

  // Candidates are sorted longest-first, so first match is best (most specific)
  // 候補は長い順にソート済みなので、最初の一致が最良（最も具体的）
  for (const { keyTokens, config } of candidates) {
    if (tokens.length >= keyTokens.length) {
      let matches = true;
      for (let j = 0; j < keyTokens.length; j++) {
        if (tokens[j] !== keyTokens[j]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        commandConfig = config;
        commandTokens = keyTokens.length;
        keyTokensMatched = keyTokens;
        break;
      }
    }
  }

  if (!commandConfig) return { matched: true, readOnly: false };

  // SECURITY: Reject brace expansion patterns {..,} / {..}
  // セキュリティ: ブレース展開パターン {..,} / {..} を拒否する
  for (let k = commandTokens; k < tokens.length; k++) {
    const token = tokens[k];
    if (!token) continue;
    // Reject brace expansion: {a,b} or {1..5}
    // ブレース展開を拒否: {a,b} や {1..5}
    if (token.includes('{') && (token.includes(',') || token.includes('..'))) {
      return { matched: true, readOnly: false };
    }
  }

  // Validate flags
  // フラグを検証する
  const commandName = keyTokensMatched.join(' ');
  if (!validateFlags(tokens, commandTokens, commandConfig, { commandName })) {
    return { matched: true, readOnly: false };
  }

  // Run additional custom validation
  // 追加の独自検証を実行する（true＝危険）
  if (
    commandConfig.additionalIsDangerousCallback &&
    commandConfig.additionalIsDangerousCallback(
      command,
      tokens.slice(commandTokens),
    )
  ) {
    return { matched: true, readOnly: false };
  }

  return { matched: true, readOnly: true };
}

// ============================================================================
// Internal: Regex-based validation (fallback)
// （内部: 正規表現ベースの検証。フォールバック用）
// ============================================================================

/**
 * Validates a single command using the SIMPLE_READONLY_REGEXES.
 * （SIMPLE_READONLY_REGEXES を使って単一コマンドを検証する）
 */
function isCommandReadOnlyViaRegex(command: string): boolean {
  const testCommand = command.trim();

  for (const { pattern } of SIMPLE_READONLY_REGEXES) {
    if (pattern.test(testCommand)) {
      // Defense-in-depth: if a git command ever reaches the regex path
      // (currently all git commands go through ALLOWLIST_INDEX instead),
      // block dangerous git flags that enable arbitrary code execution.
      // 多層防御: 万一 git コマンドが正規表現の経路に来た場合に備え
      // （現状すべての git コマンドは ALLOWLIST_INDEX 側を通る）、
      // 任意コード実行を可能にする危険な git フラグ（-c, --exec-path, --config-env）を拒否する。
      if (testCommand.includes('git')) {
        if (/\s-c[\s=]/.test(testCommand)) return false;
        if (/\s--exec-path[\s=]/.test(testCommand)) return false;
        if (/\s--config-env[\s=]/.test(testCommand)) return false;
      }
      return true;
    }
  }
  return false;
}

// ============================================================================
// Public: Single command validation
// （公開 API: 単一コマンドの検証）
// ============================================================================

/**
 * Checks if a single command (no shell operators) is read-only.
 *
 * This function:
 * 1. Strips trailing `2>&1`
 * 2. Rejects unquoted expansion ($VAR, globs)
 * 3. Tries flag-parsing validation first (more precise)
 * 4. Falls back to regex validation for simple commands
 *
 * 日本語
 * 単一コマンド（シェル演算子を含まない）が読み取り専用かを判定する。
 *
 * この関数は:
 * 1. 末尾の `2>&1` を取り除く
 * 2. クォートされていない展開（$VAR、glob）を拒否する
 * 3. まずフラグ解析による検証を試す（より精密）
 * 4. 単純なコマンドについては正規表現による検証にフォールバックする
 *
 * 【補足】呼び出し元: shellReadOnlyValidation.ts（複合コマンドを分割した各サブコマンドに対して）。
 */
export function isSingleCommandReadOnly(command: string): boolean {
  let testCommand = command.trim();

  // Handle safe stderr-to-stdout redirection at end
  // 末尾の安全なリダイレクト（標準エラーを標準出力へ）を処理する
  if (testCommand.endsWith(' 2>&1')) {
    testCommand = testCommand.slice(0, -5).trim();
  }

  // Reject unquoted expansion (globs, $VAR)
  // クォートされていない展開（glob、$VAR）を拒否する
  if (containsUnquotedExpansion(testCommand)) {
    return false;
  }

  // Try parsed validation first. Builtins and indexed commands are terminal,
  // so an unsafe semantic decision cannot fall through to a looser regex.
  // まず解析ベースの検証を試す。builtin とインデックス登録済みコマンドの判定は最終的なので、
  // 「危険」という意味的判定が、より緩い正規表現判定へすり抜けることはない。
  const parsedDecision = validateCommandViaFlagParsing(testCommand);
  if (parsedDecision.matched) {
    return parsedDecision.readOnly === true;
  }

  // Fall back to regex validation
  // 正規表現による検証にフォールバックする
  if (isCommandReadOnlyViaRegex(testCommand)) {
    return true;
  }

  return false;
}
