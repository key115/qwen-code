/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as yaml from 'yaml';
import { createDebugLogger } from './debugLogger.js';

// 【補足】このファイルの役割: スキル（SKILL.md）、サブエージェント定義、コマンド、ルール等の Markdown
// フロントマター（YAML ヘッダー）を読み書きする共通ラッパー。`yaml`（eemeli/yaml）ライブラリでの
// 本格パースに失敗した場合は簡易パーサー parseSimple() にフォールバックする。
// 主な呼び出し元: packages/core/src/skills/skill-load.ts、packages/core/src/subagents/subagent-manager.ts、
// packages/core/src/config/rulesDiscovery.ts、packages/core/src/extension/claude-converter.ts 等。
// 【補足】セキュリティ面: 結果は null プロトタイプのオブジェクトにして `__proto__` キーによる
// プロトタイプ汚染（prototype pollution）を防ぎ、!!timestamp / !!binary タグ由来の Date / Uint8Array を文字列に戻す。
// 【補足】性能面: 同じフロントマターが起動時に何度もパースされるため、プロセス内 FIFO キャッシュを持つ
// （設計: docs/design/yaml-frontmatter-parse-cache.md）。

const debugLogger = createDebugLogger('YAML_PARSER');
// 【補足】キャッシュの上限: 最大 256 エントリ、入力 16,384 UTF-16 コードユニット以下のみ対象
// （長時間プロセスでの無制限な蓄積と、大きな一回限りの文書の保持を防ぐ）。
// rawCache のキーは入力テキストそのもの、値はサニタイズ前の生のパース結果（呼び出し側には返さない）。
const MAX_CACHE_ENTRIES = 256;
const MAX_CACHE_INPUT_LENGTH = 16 * 1024;
const rawCache = new Map<string, Record<string, unknown>>();
// 【補足】`A & B & C` は交差型（intersection type）で、3 つのオプション型のプロパティをすべて持つ型。
// schema: 'core' は YAML 1.2 Core スキーマ（null/bool/int/float/str のみ）を使う指定。
const PARSE_OPTIONS: yaml.ParseOptions &
  yaml.DocumentOptions &
  yaml.SchemaOptions = {
  schema: 'core',
  // Belt-and-suspenders: filter timestamp/binary from schema tags.
  // The core schema doesn't include them, so this is a no-op in
  // practice — the real defense is in sanitizeValue() which catches
  // Date/Uint8Array from explicit !!tags that bypass schema filtering.
  //
  // 日本語
  // 念のための二重防御（belt-and-suspenders）: スキーマのタグから timestamp/binary を除外する。
  // core スキーマはもともとそれらを含まないので実質的には何もしない — 本当の防御は sanitizeValue() にあり、
  // スキーマのフィルタリングをすり抜ける明示的な !!タグ由来の Date/Uint8Array をそこで捕捉する。
  customTags: (tags) =>
    tags.filter((tag) => {
      const uri = typeof tag === 'string' ? tag : tag.tag;
      return (
        uri !== 'tag:yaml.org,2002:timestamp' &&
        uri !== 'tag:yaml.org,2002:binary' &&
        uri !== 'timestamp' &&
        uri !== 'binary'
      );
    }),
};

// 【補足】文書内のすべてのマッピングキーが null か、プリミティブ値のスカラーであるかを確認する。
// コレクション（配列/マップ）をキーにした場合などは toJS() 変換時に警告が出るが、それは
// document.warnings には現れない。そうした文書をキャッシュすると 2 回目以降に警告が出なくなり
// 挙動が変わるため、キャッシュ対象外とする判定に使う。
// yaml.visit はビジター（Visitor）パターンで AST を走査し、BREAK を返すと走査を打ち切る。
function hasQuietMapKeys(document: yaml.Document): boolean {
  let quiet = true;
  yaml.visit(document, {
    Pair(_key, pair) {
      const key = pair.key;
      // Collection-valued keys warn during toJS(), outside document.warnings.
      // コレクション値のキーは toJS() の実行中に警告を出し、それは document.warnings の外側で起きる。
      if (
        key !== null &&
        (!yaml.isScalar(key) ||
          (key.value !== null && typeof key.value === 'object'))
      ) {
        quiet = false;
        return yaml.visit.BREAK;
      }
      return undefined;
    },
  });
  return quiet;
}

/**
 * Parses a YAML string with full spec support (block scalars, nested
 * structures, etc.), falling back to the simple parser on failure so
 * that slightly malformed frontmatter still loads where possible.
 *
 * @param yamlString - YAML string to parse
 * @returns Parsed object
 *
 * 日本語
 * YAML 文字列を仕様に完全準拠して（ブロックスカラー、ネスト構造など）パースする。失敗時は簡易パーサーに
 * フォールバックするので、多少壊れたフロントマターでも可能な限り読み込める。
 * （yamlString: パースする YAML 文字列、戻り値: パース結果のオブジェクト）
 *
 * 【補足】処理の流れ:
 *   1. キャッシュ使用可否を判定（16KB 以下、かつデバッグ用環境変数 LOG_TOKENS / LOG_STREAM が未設定。
 *      これらが有効な場合は yaml ライブラリ自身のデバッグ出力を毎回出すため、キャッシュも事前検査も迂回する）
 *   2. キャッシュヒットなら、生の結果を stripNullValues で毎回新しくサニタイズして返す
 *      （呼び出し側が結果を変更してもキャッシュが汚れないよう、常に独立したコピーを返す）
 *   3. ミス時は parseDocument で事前検査し、エラー・警告なし＆キーが安全な場合だけ toJS して cacheable とする
 *   4. それ以外は従来どおり yaml.parse（警告やエラーをそのまま出す）
 *   5. 結果がプレーンオブジェクトならサニタイズして返し、cacheable なら FIFO でキャッシュに追加
 *   6. 非オブジェクト（文字列・配列など）や例外時は parseSimple() にフォールバック
 */
export function parse(yamlString: string): Record<string, unknown> {
  try {
    const useCache =
      typeof yamlString === 'string' &&
      yamlString.length <= MAX_CACHE_INPUT_LENGTH &&
      !process.env['LOG_TOKENS'] &&
      !process.env['LOG_STREAM'];
    const cached = useCache ? rawCache.get(yamlString) : undefined;
    if (cached) return stripNullValues(cached);

    let result: unknown;
    let cacheable = false;
    if (useCache) {
      const document = yaml.parseDocument(yamlString, PARSE_OPTIONS);
      if (
        document.errors.length === 0 &&
        document.warnings.length === 0 &&
        hasQuietMapKeys(document)
      ) {
        result = document.toJS({ reviver: undefined, ...PARSE_OPTIONS });
        cacheable = true;
      }
    }
    if (!cacheable) result = yaml.parse(yamlString, PARSE_OPTIONS);
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const fresh = stripNullValues(result as Record<string, unknown>);
      if (cacheable) {
        if (rawCache.size >= MAX_CACHE_ENTRIES) {
          // 【補足】Map は挿入順を保持するので、最初のキーが最古のエントリ（FIFO 追い出し）。
          rawCache.delete(rawCache.keys().next().value!);
        }
        rawCache.set(yamlString, result as Record<string, unknown>);
      }
      return fresh;
    }
    debugLogger.warn(
      `Full YAML parser returned non-object (${typeof result}), falling back to simple parser`,
    );
  } catch (error) {
    debugLogger.warn(
      `Full YAML parser failed, falling back to simple parser: ${error}`,
    );
  }
  return stripNullValues(parseSimple(yamlString));
}

/**
 * Recursively sanitizes parsed YAML values:
 * - Strips null values so callers can use `!== undefined` consistently
 * - Converts Date / Uint8Array (from explicit !!tags) back to strings
 * - Wraps nested objects in null-prototype containers to prevent
 *   prototype pollution via `__proto__` keys
 *
 * 日本語
 * パース済み YAML の値を再帰的にサニタイズする:
 * - null 値を取り除き、呼び出し側が一貫して `!== undefined` で判定できるようにする
 * - （明示的な !!タグ由来の）Date / Uint8Array を文字列に戻す
 * - ネストしたオブジェクトを null プロトタイプのコンテナで包み直し、
 *   `__proto__` キーによるプロトタイプ汚染を防ぐ
 * 【補足】配列内の null も除去される（filter で undefined を除外）。null を返すのではなく undefined を返すのは、
 * 「キーが存在しない」と同じ扱いにするため。
 */
export function sanitizeValue(value: unknown): unknown {
  if (value === null) {
    return undefined;
  }
  // Explicit YAML tags (!!timestamp, !!binary) bypass schema filtering
  // and produce Date / Uint8Array objects. Coerce them back to strings
  // so downstream code that expects plain JSON-style values stays safe.
  // 明示的な YAML タグ（!!timestamp、!!binary）はスキーマのフィルタリングを迂回して Date / Uint8Array
  // オブジェクトを生成する。プレーンな JSON 形式の値を期待する下流コードが安全であるよう、文字列に戻す。
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Uint8Array) {
    return new TextDecoder().decode(value);
  }
  // Recurse into nested plain objects so __proto__ / Date / Uint8Array
  // values inside hooks or metadata are also sanitized.
  // ネストしたプレーンオブジェクトにも再帰し、hooks や metadata の中の __proto__ / Date / Uint8Array も
  // サニタイズされるようにする。
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return stripNullValues(value as Record<string, unknown>);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeValue).filter((v) => v !== undefined);
  }
  return value;
}

// 【補足】オブジェクトの各値を sanitizeValue し、undefined になったもの（元が null）を除いた
// 新しい null プロトタイプオブジェクトを返す。sanitizeValue と相互再帰している。
function stripNullValues(
  obj: Record<string, unknown>,
): Record<string, unknown> {
  // Object.create(null) prevents prototype pollution: a YAML key of
  // "__proto__" becomes a plain own property instead of triggering the
  // __proto__ setter that would replace the object's prototype.
  // Object.create(null) はプロトタイプ汚染を防ぐ: YAML のキー "__proto__" が、オブジェクトの
  // プロトタイプを置き換えてしまう __proto__ セッターを起動する代わりに、単なる自身のプロパティになる。
  // 【補足】Java には無い JS 特有の攻撃。通常の `{}` は Object.prototype を継承しているため。
  const cleaned = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    const sanitized = sanitizeValue(value);
    if (sanitized !== undefined) {
      cleaned[key] = sanitized;
    }
  }
  return cleaned;
}

/**
 * Simple YAML parser for subagent frontmatter.
 * This is a minimal implementation that handles the basic YAML structures
 * needed for subagent configuration files.
 *
 * @param yamlString - YAML string to parse
 * @returns Parsed object
 *
 * 日本語
 * サブエージェントのフロントマター用の簡易 YAML パーサー。
 * サブエージェント設定ファイルに必要な基本的な YAML 構造だけを扱う最小限の実装。
 * （yamlString: パースする YAML 文字列、戻り値: パース結果のオブジェクト）
 * 【補足】現在は parse() のフォールバック専用。対応するのは 1 階層の `key: value`、
 * 2 スペースインデントの配列（`  - item`）と 1 段ネストのオブジェクトのみ。
 * 空行と `#` で始まる行は除外する（行末コメントは値の一部として残る）。
 * 状態変数（inArray / inObject）で「今どのブロックを読んでいるか」を管理する状態機械として動作する。
 */
function parseSimple(yamlString: string): Record<string, unknown> {
  const lines = yamlString
    .split('\n')
    .filter((line) => line.trim() && !line.trim().startsWith('#'));
  const result = Object.create(null) as Record<string, unknown>;

  let currentKey = '';
  let currentArray: unknown[] = [];
  let inArray = false;
  let currentObject = Object.create(null) as Record<string, unknown>;
  let inObject = false;
  let objectKey = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Handle array items
    // 配列要素を処理する
    if (line.startsWith('  - ')) {
      if (!inArray) {
        inArray = true;
        currentArray = [];
      }
      const itemRaw = line.substring(4).trim();
      currentArray.push(parseValue(itemRaw));
      continue;
    }

    // End of array
    // 配列の終わり（配列要素でない行が来たら、溜めた配列を確定する）
    if (inArray && !line.startsWith('  - ')) {
      result[currentKey] = currentArray;
      inArray = false;
      currentArray = [];
      currentKey = '';
    }

    // Handle nested object items (simple indentation)
    // ネストしたオブジェクトの要素を処理する（単純なインデント判定）
    if (line.startsWith('  ') && inObject) {
      const [key, ...valueParts] = line.trim().split(':');
      const value = valueParts.join(':').trim();
      currentObject[key.trim()] = parseValue(value);
      continue;
    }

    // End of object
    // オブジェクトの終わり（インデントの無い行が来たら確定する）
    if (inObject && !line.startsWith('  ')) {
      result[objectKey] = currentObject;
      inObject = false;
      currentObject = Object.create(null) as Record<string, unknown>;
      objectKey = '';
    }

    // Handle key-value pairs
    // キーと値のペアを処理する
    // 【補足】`[key, ...valueParts]` は分割代入＋残余要素。値に `:` が含まれる場合（URL など）に備え、
    // 2 つ目以降を join(':') で復元する。
    if (line.includes(':')) {
      const [key, ...valueParts] = line.split(':');
      const value = valueParts.join(':').trim();

      if (value === '') {
        // This might be the start of an object or array
        // オブジェクトまたは配列の開始かもしれない
        currentKey = key.trim();

        // Look ahead to determine if this is an array or object
        // 次の行を先読みして、配列かオブジェクトかを判定する
        if (i + 1 < lines.length) {
          const nextLine = lines[i + 1];
          if (nextLine.startsWith('  - ')) {
            // Next line is an array item, so this will be handled in the next iteration
            // 次の行は配列要素なので、次の反復で処理される
            continue;
          } else if (nextLine.startsWith('  ')) {
            // Next line is indented, so this is an object
            // 次の行がインデントされているので、これはオブジェクト
            inObject = true;
            objectKey = currentKey;
            currentObject = Object.create(null) as Record<string, unknown>;
            currentKey = '';
            continue;
          }
        }
      } else {
        result[key.trim()] = parseValue(value);
      }
    }
  }

  // Handle remaining array or object
  // 最後まで残っている配列またはオブジェクトを確定する
  if (inArray) {
    result[currentKey] = currentArray;
  }
  if (inObject) {
    result[objectKey] = currentObject;
  }

  return result;
}

/**
 * Serializes a record back to YAML using the full eemeli/yaml stringifier so
 * arbitrarily nested values (e.g. CC-style `mcpServers` / `hooks`) round-trip
 * cleanly. The previous hand-rolled formatter only walked one level of
 * nesting and emitted `[object Object]` for anything deeper, corrupting the
 * file on save — see `docs/design/yaml-parser-replacement.md` for the audit.
 *
 * `lineWidth: 0` disables automatic line wrapping so multi-line strings are
 * preserved as-is, matching the stable-output posture the test suite assumes.
 *
 * 日本語
 * レコードを eemeli/yaml の完全な stringify で YAML に戻すので、任意の深さにネストした値
 * （例: CC（Claude Code）形式の `mcpServers` / `hooks`）もきれいに往復（round-trip）できる。
 * 以前の手書きフォーマッターは 1 階層しかたどらず、それより深いものには `[object Object]` を出力し、
 * 保存時にファイルを壊していた — 監査内容は `docs/design/yaml-parser-replacement.md` を参照。
 *
 * `lineWidth: 0` は自動折り返しを無効にし、複数行文字列をそのまま保持する。これはテストスイートが
 * 前提とする安定した出力方針に合わせたもの。
 * 【補足】packages/core/src/subagents/subagent-manager.ts（サブエージェント定義の保存）と
 * packages/core/src/extension/claude-converter.ts（Claude Code 拡張の変換）、
 * packages/core/src/utils/toml-to-markdown-converter.ts（TOML コマンドの Markdown 化）から呼ばれる。
 */
export function stringify(
  obj: Record<string, unknown>,
  options?: { lineWidth?: number; minContentWidth?: number },
): string {
  return yaml.stringify(obj, {
    lineWidth: options?.lineWidth ?? 0,
    minContentWidth: options?.minContentWidth ?? 20,
  });
}

/**
 * Parses a value string into appropriate JavaScript type.
 *
 * 日本語
 * 値の文字列を適切な JavaScript の型に変換する。
 * 【補足】true/false/null、ダブルクォート文字列（`\"` と `\\` のみアンエスケープ）、数値、それ以外は文字列。
 * シングルクォートは扱わない（引用符付きのまま文字列になる）。
 */
function parseValue(value: string): unknown {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null') return null;
  if (value === '') return '';

  // Handle quoted strings
  // ダブルクォートで囲まれた文字列を処理する
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    const unquoted = value.slice(1, -1);
    // Unescape quotes and backslashes
    // 引用符とバックスラッシュのエスケープを解除する
    return unquoted.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }

  // Try to parse as number
  // 数値としてのパースを試みる
  // 【補足】Number('Infinity') は有限でないので除外され、文字列のまま返る。
  const num = Number(value);
  if (!isNaN(num) && isFinite(num)) {
    return num;
  }

  // Return as string
  // 文字列として返す
  return value;
}
