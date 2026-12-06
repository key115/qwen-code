/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parse as shellQuoteParse } from 'shell-quote';
import type { SkillDefinition } from '@qwen-code/resource';
import {
  ENV_SKILL_DIR,
  ENV_SKILL_SESSION_ID,
  ENV_SKILL_CONFIG_DIR,
  ENV_SKILL_USER_CONFIG_DIR,
} from '../config/brand.js';
import {
  CONFIG_DIR,
  GLOBAL_CONFIG_DIR,
  getUserConfigDisplayPath,
} from './paths.js';
import { substitutePluginVariables } from '../plugins/configuration/pluginOptionsStorage.js';

// 【補足】このファイルの役割: スキル（SKILL.md）やカスタムコマンドの本文に書かれたプレースホルダーを、
// ユーザーが入力した引数や環境固有の値で置き換える。例: 本文 "Review $ARGUMENTS" と引数 "src/a.ts" →
// "Review src/a.ts"。
// 主な呼び出し元: skills/inlineSkillActivation.ts（substituteSkillBody）、
// plugins/management/pluginManagement.ts（parseArguments）。
// 置換結果はそのまま LLM へのプロンプトになるため、置換ミスは LLM への指示の誤りに直結する。

/**
 * Parse an arguments string into an array of individual arguments.
 * Uses shell-quote for proper shell argument parsing including quoted strings.
 *
 * Examples:
 * - "foo bar baz" => ["foo", "bar", "baz"]
 * - 'foo "hello world" baz' => ["foo", "hello world", "baz"]
 * - "foo 'hello world' baz" => ["foo", "hello world", "baz"]
 *
 * 日本語
 * 引数文字列を個々の引数の配列に分解する。
 * shell-quote ライブラリでシェルと同様に解析するため、クォートで囲まれた文字列も 1 つの引数として扱える。
 *
 * 例:（上の Examples と同じ）
 */
export function parseArguments(args: string): string[] {
  if (!args || !args.trim()) {
    return [];
  }

  try {
    // Return $KEY to preserve variable syntax literally (don't expand variables)
    // （日本語）$KEY をそのまま返して変数の記法を文字どおり残す（変数展開はしない）
    const tokens = shellQuoteParse(args, (key) => `$${key}`);

    // Filter to only string tokens (ignore shell operators, etc.)
    // （日本語）文字列トークンだけを残す（シェル演算子 | や && などのオブジェクトは無視する）
    // 【補足】`(token): token is string =>` は型ガード（type guard）。filter 後の配列型が string[] に絞られる。
    return tokens.filter((token): token is string => typeof token === 'string');
  } catch {
    // Fall back to simple whitespace split if parsing fails
    // （日本語）解析に失敗したら（例: 閉じられていないクォート）、単純に空白で分割する
    return args.split(/\s+/).filter(Boolean);
  }
}

/**
 * Parse argument names from the frontmatter 'arguments' field.
 * Accepts either a space-separated string or an array of strings.
 *
 *
 * 日本語
 * frontmatter（Markdown 先頭の YAML ヘッダー）の 'arguments' フィールドから引数名を取り出す。
 * 空白区切りの文字列、または文字列の配列のどちらも受け付ける。
 * Examples:
 * - "foo bar baz" => ["foo", "bar", "baz"]
 * - ["foo", "bar", "baz"] => ["foo", "bar", "baz"]
 */
export function parseArgumentNames(
  argumentNames: string | string[] | undefined,
): string[] {
  if (!argumentNames) {
    return [];
  }

  // Filter out empty strings and numeric-only names (which conflict with $0, $1 shorthand)
  // （日本語）空文字列と数字だけの名前は除外する（$0, $1 の短縮記法と衝突するため）
  const isValidName = (name: string): boolean =>
    typeof name === 'string' && name.trim() !== '' && !/^\d+$/.test(name);

  if (Array.isArray(argumentNames)) {
    return argumentNames.filter(isValidName);
  }
  if (typeof argumentNames === 'string') {
    return argumentNames.split(/\s+/).filter(isValidName);
  }
  return [];
}

/**
 * Generate argument hint showing remaining unfilled args.
 *
 * 日本語
 * まだ入力されていない残りの引数を示すヒントを生成する。
 * 【補足】cli/src/ui/hooks/useCommandCompletion.tsx から呼ばれ、スラッシュコマンド入力中に次に入力すべき引数を表示する。
 * 例: argNames=["file","mode","out"], typedArgs=["a.ts"] → "[mode] [out]"
 *
 * @param argNames - Array of argument names from frontmatter （frontmatter から得た引数名の配列）
 * @param typedArgs - Arguments the user has typed so far （ユーザーがここまでに入力した引数）
 * @returns Hint string like "[arg2] [arg3]" or undefined if all filled （"[arg2] [arg3]" のようなヒント文字列。すべて入力済みなら undefined）
 */
export function generateProgressiveArgumentHint(
  argNames: string[],
  typedArgs: string[],
): string | undefined {
  const remaining = argNames.slice(typedArgs.length);
  if (remaining.length === 0) return undefined;
  return remaining.map((name) => `[${name}]`).join(' ');
}

/**
 * Substitute $ARGUMENTS placeholders in content with actual argument values.
 *
 * 日本語
 * 本文中の $ARGUMENTS 系プレースホルダーを実際の引数値で置換する。
 * 【補足】置換の順序（順序が重要。$ARGUMENTS を先に置換すると $ARGUMENTS[0] が壊れるため）:
 * 1. 名前付き引数 $foo, $bar（argumentNames の位置 i → parsedArgs[i]）
 * 2. 添字付き $ARGUMENTS[0], $ARGUMENTS[1]
 * 3. 短縮記法 $0, $1
 * 4. $ARGUMENTS（引数文字列全体）
 * 5. 何も置換されず appendIfNoPlaceholder が true なら、末尾に "ARGUMENTS: ..." を追記
 *    （プレースホルダーを書いていないスキルでも、LLM が引数を受け取れるようにするため）
 * 例: content="Compare $0 with $1", args="a.ts b.ts" → "Compare a.ts with b.ts"
 *
 * @param content - The content containing placeholders （プレースホルダーを含む本文）
 * @param args - The raw arguments string (may be undefined/null) （生の引数文字列。undefined/null の場合あり）
 * @param appendIfNoPlaceholder - If true and no placeholders are found, appends "ARGUMENTS: {args}" to content （true かつプレースホルダーが無ければ本文末尾に "ARGUMENTS: {args}" を追記する）
 * @param argumentNames - Optional array of named arguments (e.g., ["foo", "bar"]) that map to indexed positions （位置に対応付けられる名前付き引数の配列。省略可。例: ["foo", "bar"]）
 * @returns The content with placeholders substituted （プレースホルダー置換後の本文）
 */
export function substituteArguments(
  content: string,
  args: string | undefined,
  appendIfNoPlaceholder = true,
  argumentNames: string[] = [],
): string {
  // undefined/null means no args provided - return content unchanged
  // empty string is a valid input that should replace placeholders with empty
  // （日本語）undefined/null は「引数が渡されていない」ことを意味するので本文をそのまま返す。
  // 空文字列は有効な入力で、プレースホルダーを空文字に置き換えるべきもの。
  if (args === undefined || args === null) {
    return content;
  }

  const parsedArgs = parseArguments(args);
  const originalContent = content;

  // Replace named arguments (e.g., $foo, $bar) with their values
  // Named arguments map to positions: argumentNames[0] -> parsedArgs[0], etc.
  // （日本語）名前付き引数（例: $foo, $bar）を値で置き換える。
  // 名前付き引数は位置に対応する: argumentNames[0] -> parsedArgs[0] など。
  for (let i = 0; i < argumentNames.length; i++) {
    const name = argumentNames[i];
    if (!name) continue;

    // Match $name but not $name[...] or $nameXxx (word chars)
    // Also ensure we match word boundaries to avoid partial matches
    // （日本語）$name にはマッチさせるが、$name[...] や $nameXxx（後ろに単語文字が続くもの）にはマッチさせない。
    // 部分一致を避けるため単語の境界も確認する。
    // 【補足】(?![\[\w]) は否定先読み（negative lookahead）。「直後が [ や英数字でない」ことを条件にする。
    // 【推測】name は正規表現用にエスケープされていないため、記号を含む名前は想定外。
    content = content.replace(
      new RegExp(`\\$${name}(?![\\[\\w])`, 'g'),
      parsedArgs[i] ?? '',
    );
  }

  // Replace indexed arguments ($ARGUMENTS[0], $ARGUMENTS[1], etc.)
  // （日本語）添字付き引数（$ARGUMENTS[0], $ARGUMENTS[1] など）を置き換える。範囲外の添字は空文字になる。
  content = content.replace(/\$ARGUMENTS\[(\d+)\]/g, (_, indexStr: string) => {
    const index = parseInt(indexStr, 10);
    return parsedArgs[index] ?? '';
  });

  // Replace shorthand indexed arguments ($0, $1, etc.)
  // （日本語）短縮形の添字付き引数（$0, $1 など）を置き換える
  content = content.replace(/\$(\d+)(?!\w)/g, (_, indexStr: string) => {
    const index = parseInt(indexStr, 10);
    return parsedArgs[index] ?? '';
  });

  // Replace $ARGUMENTS with the full arguments string
  // （日本語）$ARGUMENTS を引数文字列全体で置き換える
  // 【補足】replaceAll の第 2 引数が文字列だと "$&" などの特殊置換パターンが解釈される点に注意（args 内の $ 記号）。
  content = content.replaceAll('$ARGUMENTS', args);

  // If no placeholders were found and appendIfNoPlaceholder is true, append
  // But only if args is non-empty (empty string means command invoked with no args)
  // （日本語）プレースホルダーが 1 つも無く appendIfNoPlaceholder が true なら追記する。
  // ただし args が空でない場合に限る（空文字列は「引数なしでコマンドが呼ばれた」ことを意味する）。
  if (content === originalContent && appendIfNoPlaceholder && args) {
    content = content + `\n\nARGUMENTS: ${args}`;
  }

  return content;
}

/**
 * Full skill body substitution: argument placeholders + environment variables.
 *
 * Combines {@link substituteArguments} with branded skill directory, session,
 * and configuration directory placeholders. Qwen uses `${QWEN_CONFIG_DIR}` and
 * `${QWEN_USER_CONFIG_DIR}`; other builds use their configured brand prefix.
 * A complete branded user path resolves through the effective user config root
 * before the bare directory-name placeholder is replaced. Unbranded
 * `${PROJECT_CONFIG_DIR}` and `${USER_CONFIG_DIR}` remain literal.
 *
 * When `pluginPath` is provided, also substitutes plugin-only variables
 * (branded plugin root/data names plus their `${CLAUDE_*}`
 * aliases — including `${CLAUDE_SESSION_ID}`) via
 * {@link substitutePluginVariables}. The CLAUDE_-prefixed alias for the
 * session id intentionally lives in the plugin layer so non-plugin skill
 * bodies don't pick up upstream-flavoured names. Only the skill fork
 * activation path passes `pluginPath`; inline plugin commands use
 * PluginCommandLoader's lighter pipeline.
 *
 * 日本語
 * スキル本文の完全な置換: 引数プレースホルダー + 環境変数。
 *
 * {@link substituteArguments} に加え、ブランド名付きのスキルディレクトリ・セッション・設定ディレクトリの
 * プレースホルダーも置換する。Qwen では `${QWEN_CONFIG_DIR}` と `${QWEN_USER_CONFIG_DIR}` を使い、
 * 他のビルドでは設定されたブランド接頭辞を使う。ブランド付きのユーザーパス（`~/${...}` の完全な形）は、
 * 裸のディレクトリ名プレースホルダーを置換する前に、実効的なユーザー設定ルートへ解決される。
 * ブランド無しの `${PROJECT_CONFIG_DIR}` と `${USER_CONFIG_DIR}` は文字どおり残る。
 *
 * `pluginPath` が渡された場合は、プラグイン専用の変数（ブランド付きのプラグインルート/データ名と、
 * その `${CLAUDE_*}` 別名 — `${CLAUDE_SESSION_ID}` を含む）も {@link substitutePluginVariables} で置換する。
 * セッション ID の CLAUDE_ 接頭辞付き別名は意図的にプラグイン層に置いており、プラグイン以外のスキル本文が
 * 上流（upstream）由来の名前を拾わないようにしている。`pluginPath` を渡すのはスキルのフォーク起動経路だけで、
 * インラインのプラグインコマンドは PluginCommandLoader の軽量なパイプラインを使う。
 */
export function substituteSkillBody(
  skill: Pick<SkillDefinition, 'body' | 'arguments' | 'isBuiltin'>,
  opts: {
    args?: string;
    skillDir: string;
    sessionId: string;
    pluginPath?: string;
    pluginId?: string;
  },
): string {
  const argumentNames = (skill.arguments ?? []).map((a) => a.name);
  // 【補足】replaceAll の第 2 引数に関数（() => 値）を渡しているのは、値の中の "$" を特殊置換パターンとして
  // 解釈させないため（Windows パスやセッション ID をそのまま埋め込む）。
  // '~/${...USER_CONFIG_DIR}' を '${...USER_CONFIG_DIR}' より先に置換しないと、後者が先に一部を置き換えてしまう。
  let result = substituteArguments(skill.body, opts.args, true, argumentNames);
  result = result.replaceAll('${' + ENV_SKILL_DIR + '}', () => opts.skillDir);
  result = result.replaceAll(
    '${' + ENV_SKILL_SESSION_ID + '}',
    () => opts.sessionId,
  );
  result = result.replaceAll('~/${' + ENV_SKILL_USER_CONFIG_DIR + '}', () =>
    getUserConfigDisplayPath(),
  );
  result = result.replaceAll(
    '${' + ENV_SKILL_CONFIG_DIR + '}',
    () => CONFIG_DIR,
  );
  result = result.replaceAll(
    '${' + ENV_SKILL_USER_CONFIG_DIR + '}',
    () => GLOBAL_CONFIG_DIR,
  );
  if (opts.pluginPath) {
    result = substitutePluginVariables(result, {
      path: opts.pluginPath,
      pluginId: opts.pluginId,
      sessionId: opts.sessionId,
    });
  }
  return result;
}
