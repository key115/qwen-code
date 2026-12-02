/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: JSON Schema によるデータ検証ユーティリティ（ライブラリ Ajv のラッパー）。
// 主な用途は、LLM が生成したツール呼び出し引数（function call arguments）をツール実行前に検証すること。
// LLM は `"true"`（文字列）を真偽値の代わりに出すなど型を間違えやすいため、検証に失敗した場合は
// スキーマを見ながら値を「矯正（coercion）」して再検証する 4 段階（＋α）の補正処理を持つ。
// 主な呼び出し元:
// - packages/core/src/tools/tools.ts（BaseDeclarativeTool のパラメーター検証 → SchemaValidator.validate）
// - packages/core/src/tools/execution-tool.ts、ripGrep.ts、packages/core/src/utils/sideQuery.ts
// - packages/cli/src/config/config.ts（--json-schema の厳格コンパイル → compileStrict）
// - packages/core/src/agents/runtime/workflow-schema.ts（compileStrict / compileIsolated）
// draft-07（既定）と draft-2020-12（$schema で指定、rmcp 製 MCP サーバーが使用）の両方に対応する。

import AjvPkg, {
  type AnySchema,
  type Ajv,
  type ErrorObject,
  type ValidateFunction,
} from 'ajv';
// Ajv2020 is the documented way to use draft-2020-12: https://ajv.js.org/json-schema.html#draft-2020-12
// Ajv2020 は draft-2020-12 を使うための公式に文書化された方法。
// eslint-disable-next-line import/no-internal-modules
import Ajv2020Pkg from 'ajv/dist/2020.js';
import * as addFormats from 'ajv-formats';
import { createDebugLogger } from './debugLogger.js';

// Ajv's ESM/CJS interop: use 'any' for compatibility as recommended by Ajv docs
// Ajv の ESM/CJS 相互運用: Ajv のドキュメントの推奨どおり、互換性のため 'any' を使う。
// 【補足】CommonJS パッケージを ESM から import すると、本体が `.default` に入る場合と入らない場合が
// あるため、`.default || 本体` で両方に対応している。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const AjvClass = (AjvPkg as any).default || AjvPkg;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Ajv2020Class = (Ajv2020Pkg as any).default || Ajv2020Pkg;

const debugLogger = createDebugLogger('SchemaValidator');

const ajvOptions = {
  // See: https://ajv.js.org/options.html#strict-mode-options
  // strictSchema defaults to true and prevents use of JSON schemas that
  // include unrecognized keywords. The JSON schema spec specifically allows
  // for the use of non-standard keywords and the spec-compliant behavior
  // is to ignore those keywords.
  //
  // 日本語
  // 参照: https://ajv.js.org/options.html#strict-mode-options
  // strictSchema は既定で true で、未知のキーワードを含む JSON Schema の使用を禁止する。
  // JSON Schema 仕様は非標準キーワードの使用を明示的に認めており、仕様準拠の挙動は
  // それらのキーワードを無視することである。
  strictSchema: false,
  // Ajv still validates known formats, but MCP/OpenAPI schemas often include
  // annotation-only formats like uint64 that would otherwise spam stderr.
  // Ajv は既知の format は引き続き検証するが、MCP/OpenAPI のスキーマには uint64 のような
  // 注釈専用の format がよく含まれ、そのままだと stderr に警告が大量に出てしまう。
  // 【補足】そのため "unknown format " で始まる警告だけを握りつぶすロガーを渡している。
  logger: {
    // eslint-disable-next-line no-console
    log: (...args: unknown[]) => console.log(...args),
    warn: (...args: unknown[]) => {
      if (
        typeof args[0] === 'string' &&
        args[0].startsWith('unknown format ')
      ) {
        return;
      }
      // eslint-disable-next-line no-console
      console.warn(...args);
    },
    // eslint-disable-next-line no-console
    error: (...args: unknown[]) => console.error(...args),
  },
};

// Draft-07 validator (default)
// Draft-07 用のバリデーター（既定）
const ajvDefault: Ajv = new AjvClass(ajvOptions);

// Draft-2020-12 validator for MCP servers using rmcp
// rmcp を使う MCP サーバー向けの Draft-2020-12 用バリデーター
const ajv2020: Ajv = new Ajv2020Class(ajvOptions);

// 【補足】ajv-formats を登録すると "email" "uri" "date-time" などの format キーワードが検証される。

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const addFormatsFunc = (addFormats as any).default || addFormats;
addFormatsFunc(ajvDefault);
addFormatsFunc(ajv2020);

// Canonical draft-2020-12 meta-schema URI (used by rmcp MCP servers).
// JSON Schema authors commonly include both `…/schema` and `…/schema#`
// — the trailing `#` is an empty fragment and points at the same
// document. Normalize before comparing so either form selects ajv2020.
//
// 日本語
// draft-2020-12 の正規のメタスキーマ URI（rmcp 製 MCP サーバーが使用）。
// JSON Schema の作者は `…/schema` と `…/schema#` の両方をよく書く —— 末尾の `#` は空のフラグメントで、
// 同じドキュメントを指す。比較前に正規化し、どちらの形でも ajv2020 が選ばれるようにする。
const DRAFT_2020_12_SCHEMA = 'https://json-schema.org/draft/2020-12/schema';

function isDraft2020Uri(uri: unknown): boolean {
  if (typeof uri !== 'string') return false;
  const normalized = uri.endsWith('#') ? uri.slice(0, -1) : uri;
  return normalized === DRAFT_2020_12_SCHEMA;
}

/**
 * Returns the appropriate validator based on schema's $schema field.
 * （スキーマの $schema フィールドに応じて適切なバリデーターを返す。）
 */
function getValidator(schema: AnySchema): Ajv {
  if (
    typeof schema === 'object' &&
    schema !== null &&
    '$schema' in schema &&
    isDraft2020Uri(schema.$schema)
  ) {
    return ajv2020;
  }
  return ajvDefault;
}

// Ajv caches every compiled schema by object identity for the life of the
// process. Callers that rebuild their tools (and so their schema objects) for
// each call would otherwise add one compiled validator per call. Equal schemas
// therefore share one validator, keyed by their JSON text and compiled from a
// copy parsed from that text, so an entry always matches its key even if a
// caller later mutates its own schema object. A schema that JSON text does not
// describe exactly, such as one holding NaN or undefined, or whose copy fails
// to compile, is compiled as Ajv always compiled it, without sharing.
//
// 日本語
// Ajv はコンパイルしたすべてのスキーマを、オブジェクトの同一性（参照）をキーにプロセスの存続期間中
// キャッシュする。呼び出しごとにツール（したがってスキーマオブジェクト）を作り直す呼び出し元があると、
// 呼び出しのたびにコンパイル済みバリデーターが 1 つずつ増えてしまう（メモリリーク）。そこで内容の等しい
// スキーマは 1 つのバリデーターを共有する: キーは JSON テキストで、そのテキストからパースしたコピーを
// コンパイルする。これにより、呼び出し元が後で自分のスキーマオブジェクトを変更しても、エントリーは
// 常にキーと一致する。JSON テキストで正確に表せないスキーマ（NaN や undefined を含むものなど）や、
// コピーのコンパイルに失敗するスキーマは、共有せず、Ajv が従来どおりにコンパイルする。
// 【補足】各フィールドの役割:
// - bySchema: スキーマオブジェクト → バリデーター（WeakMap なのでオブジェクトが GC されれば消える）
// - byText: JSON テキスト → バリデーター（内容が同じスキーマ間で共有）
// - failedTexts: コピーのコンパイルに失敗した JSON テキスト（再試行しない）
// - direct: 共有の対象外とし、毎回 Ajv に直接コンパイルさせるスキーマオブジェクト
interface CompiledSchemas {
  readonly bySchema: WeakMap<object, ValidateFunction>;
  readonly byText: Map<string, ValidateFunction>;
  readonly failedTexts: Set<string>;
  /** Schema objects that are compiled as Ajv always compiled them. （Ajv が従来どおりにコンパイルするスキーマオブジェクト。） */
  readonly direct: WeakSet<object>;
}
// 【補足】Ajv インスタンス（draft-07 用 / 2020-12 用）ごとにキャッシュを分ける。
const compiledSchemas = new WeakMap<Ajv, CompiledSchemas>();

// 【補足】上記キャッシュを使ってスキーマをコンパイルする。手順:
// 1. 真偽値スキーマなどオブジェクト以外はそのままコンパイル。
// 2. 同じオブジェクトを以前見ていればその結果を返す（再シリアライズしない）。
// 3. direct 登録済み、または JSON で正確に表せない / 以前失敗したテキストなら直接コンパイル。
// 4. 同じ JSON テキストのバリデーターがあれば共有し、無ければコピーをコンパイルして登録する。
function compileOnce(validator: Ajv, schema: AnySchema): ValidateFunction {
  if (typeof schema !== 'object' || schema === null) {
    return validator.compile(schema);
  }
  let compiled = compiledSchemas.get(validator);
  if (!compiled) {
    compiled = {
      bySchema: new WeakMap(),
      byText: new Map(),
      failedTexts: new Set(),
      direct: new WeakSet(),
    };
    compiledSchemas.set(validator, compiled);
  }
  // A schema object seen before is answered as it was then, without being
  // serialized again.
  // 以前見たスキーマオブジェクトには、再シリアライズせずに当時と同じ答えを返す。
  let validate = compiled.bySchema.get(schema);
  if (validate) {
    return validate;
  }
  if (compiled.direct.has(schema)) {
    return validator.compile(schema);
  }
  const key = exactJsonText(schema);
  if (key === undefined || compiled.failedTexts.has(key)) {
    compiled.direct.add(schema);
    return validator.compile(schema);
  }
  validate = compiled.byText.get(key);
  if (!validate) {
    try {
      validate = validator.compile(JSON.parse(key) as AnySchema);
    } catch (copyError) {
      // Ajv keeps a schema object whose compile fails after its references
      // were collected, and compiles it on a later call, so such schemas
      // keep that behavior.
      // Ajv は、参照（$ref）の収集後にコンパイルが失敗したスキーマオブジェクトを保持しておき、
      // 後の呼び出しでコンパイルする。そのためそのようなスキーマについてはこの挙動を保つ
      // （＝共有をやめ、元のオブジェクトを直接 Ajv に渡す）。
      compiled.failedTexts.add(key);
      compiled.direct.add(schema);
      try {
        return validator.compile(schema);
      } catch {
        // The object fails as its copy did, or as a duplicate of the $id its
        // copy claimed first. Either way the copy's error is its own.
        // 元のオブジェクトも、コピーと同じ理由か、コピーが先に登録した $id の重複として失敗する。
        // どちらにせよ、報告すべきはコピーのエラーである。
        throw copyError;
      }
    }
    compiled.byText.set(key, validate);
  }
  compiled.bySchema.set(schema, validate);
  return validate;
}

/**
 * The JSON text of a value, if it describes the value exactly. The value is
 * read as data, so a Proxy or a getter is taken at what its text records.
 *
 * 日本語
 * 値が JSON テキストで正確に表現できる場合、そのテキストを返す（できなければ undefined）。
 * 値はデータとして読むので、Proxy やゲッターはテキストに記録された値として扱われる。
 * 【補足】JSON.stringify の replacer 関数で各値を検査し、不正確な値があれば例外を投げて中断する。
 */
function exactJsonText(value: object): string | undefined {
  try {
    return JSON.stringify(value, function (this: unknown, key, converted) {
      // `this` holds the value before any toJSON conversion.
      // `this` は toJSON による変換前の値（親オブジェクト）を保持している。
      if (!isExactJsonValue((this as Record<string, unknown>)[key])) {
        throw new TypeError('The schema is not exact JSON.');
      }
      return converted;
    });
  } catch {
    return undefined;
  }
}

// 【補足】値が JSON テキストへ往復しても変わらないか（NaN/Infinity・undefined・関数・独自プロトタイプ・
// toJSON・シンボルキーや非列挙キー等が無いか）を判定する。
function isExactJsonValue(value: unknown): boolean {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true;
    case 'number':
      // The text writes -0 as 0, which Ajv validates alike.
      // テキストでは -0 は 0 と書かれるが、Ajv はどちらも同じように検証する。
      return Number.isFinite(value);
    case 'object': {
      if (value === null) {
        return true;
      }
      const array = Array.isArray(value);
      const prototype: unknown = Object.getPrototypeOf(value);
      return (
        // Ajv's const and enum tell an object without a prototype from a
        // plain one.
        // Ajv の const と enum は、プロトタイプを持たないオブジェクトと通常のオブジェクトを区別する。
        prototype === (array ? Array.prototype : Object.prototype) &&
        typeof (value as Record<string, unknown>)['toJSON'] !== 'function' &&
        // Only enumerable string keys reach the text, and of an array only its
        // indexes, which with its length must be all its keys: a JSON pointer
        // in a $ref can reach any key.
        // テキストに出るのは列挙可能な文字列キーだけで、配列ならインデックスだけである。
        // したがってそれ（配列なら length を加えたもの）がすべてのキーでなければならない:
        // $ref 内の JSON ポインターはどのキーにも到達できるため。
        Reflect.ownKeys(value).length ===
          (array ? (value as unknown[]).length + 1 : Object.keys(value).length)
      );
    }
    default:
      return false;
  }
}

/**
 * Simple utility to validate objects against JSON Schemas.
 * Supports both draft-07 (default) and draft-2020-12 schemas.
 *
 * 日本語
 * オブジェクトを JSON Schema で検証するシンプルなユーティリティ。
 * draft-07（既定）と draft-2020-12 の両方のスキーマに対応する。
 * 【補足】静的メソッドだけを持つクラス（Java のユーティリティクラスに相当）。
 * 用途別に 4 つの入口がある: validate（LLM 引数を寛容に検証・矯正）、validateStrict（信頼データの厳格検証）、
 * compileStrict（スキーマ自体の厳格チェック）、compileIsolated（独立したバリデーターの生成）。
 */
export class SchemaValidator {
  /**
   * Validates trusted application data without coercion or fail-open schema
   * handling. Unlike {@link validate}, this method never mutates `data` and
   * reports schema compilation failures to the caller.
   *
   * 日本語
   * 信頼できるアプリケーションデータを、矯正（coercion）も、スキーマ不備時に検証を素通しする
   * （fail-open）処理もせずに検証する。{@link validate} と異なり、このメソッドは `data` を決して変更せず、
   * スキーマのコンパイル失敗を呼び出し元に報告する。
   * 【補足】戻り値は null（成功）またはエラーメッセージ。allErrors: true で全エラーを列挙する。
   * 呼び出し元の例: packages/cli/src/ui/utils/export/export-transcript-document.ts。
   */
  static validateStrict(schema: unknown, data: unknown): string | null {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      return 'schema must be a JSON object';
    }
    const strictAjv: Ajv = isDraft2020Uri(
      (schema as { $schema?: unknown }).$schema,
    )
      ? new Ajv2020Class({ allErrors: true, strictSchema: true })
      : new AjvClass({ allErrors: true, strictSchema: true });
    addFormatsFunc(strictAjv);
    try {
      const validate = strictAjv.compile(schema as AnySchema);
      return validate(data)
        ? null
        : strictAjv.errorsText(validate.errors, { dataVar: 'value' });
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Strictly compiles a schema. Returns an error message if the schema is
   * malformed or uses unsupported draft/features for our Ajv configuration
   * (see {@link getValidator} — `$schema` selects between draft-07 and
   * draft-2020-12; anything else falls through to draft-07's compiler).
   * Returns null on success. Unlike {@link validate}, this does NOT
   * silently skip on compile failure — callers (e.g. the CLI's
   * `--json-schema` parser) need to surface invalid schemas instead of
   * letting them no-op at runtime.
   *
   * `options.allowMatchingProperties` lets a property named in `properties`
   * also match a `patternProperties` pattern, which JSON Schema permits (both
   * apply); every other strict check stays on.
   *
   * 日本語
   * スキーマを厳格にコンパイルする。スキーマが不正、または我々の Ajv 設定で未対応の draft/機能を使って
   * いればエラーメッセージを返す（{@link getValidator} 参照 —— `$schema` で draft-07 と draft-2020-12 を
   * 切り替え、それ以外は draft-07 のコンパイラーにフォールスルーする）。成功時は null を返す。
   * {@link validate} と異なり、コンパイル失敗を黙ってスキップしない —— 呼び出し元（例: CLI の
   * `--json-schema` パーサー）は、不正なスキーマが実行時に何もしないまま放置されるのではなく、
   * ユーザーに提示する必要があるため。
   *
   * `options.allowMatchingProperties` は、`properties` で名前を挙げたプロパティが `patternProperties` の
   * パターンにも一致することを許す（JSON Schema では許されており、両方が適用される）。
   * それ以外の厳格チェックはすべて有効のまま。
   * 【補足】呼び出し元: packages/cli/src/config/config.ts（--json-schema）、
   * packages/core/src/agents/runtime/workflow-schema.ts、openaiContentGenerator/converter.ts。
   */
  static compileStrict(
    schema: unknown,
    options: { allowMatchingProperties?: boolean } = {},
  ): string | null {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      return 'schema must be a JSON object';
    }
    // Use a dedicated Ajv with `strictSchema: true` so typos like
    // `propertees` raise instead of being silently ignored. The shared
    // ajvDefault/ajv2020 instances run with `strictSchema: false` so
    // unknown MCP keywords don't break runtime validation — that
    // leniency is wrong for explicit user-supplied schemas where
    // `compileStrict` is exactly the surface meant to surface mistakes.
    //
    // We deliberately do NOT pass `strict: true` (which would also
    // enable `strictRequired`, `strictTypes`, etc): those rules go
    // beyond JSON Schema validity and would reject spec-valid schemas
    // like `{type:'object', required:['x']}` (no matching `properties`)
    // or anything using a custom `format`. Keep typo detection;
    // tolerate the looser-but-still-spec-valid patterns users actually
    // ship in `--json-schema`.
    //
    // 日本語
    // `strictSchema: true` の専用 Ajv を使い、`propertees` のようなタイプミスを黙って無視せずエラーにする。
    // 共有の ajvDefault/ajv2020 インスタンスは、未知の MCP キーワードで実行時検証が壊れないよう
    // `strictSchema: false` で動いている —— その寛容さは、ユーザーが明示的に与えたスキーマには不適切で、
    // `compileStrict` はまさに誤りを表に出すための窓口である。
    //
    // 意図的に `strict: true` は渡さない（`strictRequired` や `strictTypes` なども有効になってしまう）:
    // それらの規則は JSON Schema としての妥当性を超えており、`{type:'object', required:['x']}`
    // （対応する `properties` が無い）や独自の `format` を使うものなど、仕様上妥当なスキーマまで拒否してしまう。
    // タイプミスの検出は保ちつつ、ユーザーが実際に `--json-schema` で使う、緩めだが仕様上妥当な書き方は許容する。
    const strictOptions = {
      strictSchema: true, // catches unknown keywords (typos) （未知のキーワード＝タイプミスを検出）
      strictRequired: false, // allow `required` without `properties` （`properties` 無しの `required` を許可）
      strictTypes: false, // allow inferred / partial type info （推論・部分的な型情報を許可）
      validateFormats: false, // unknown `format` values don't fail （未知の `format` 値で失敗しない）
      allowUnionTypes: true, // type: ["a","b"] （type の配列指定を許可）
      allowMatchingProperties: options.allowMatchingProperties === true,
    };
    const strictAjv: Ajv = isDraft2020Uri(
      (schema as { $schema?: unknown }).$schema,
    )
      ? new Ajv2020Class(strictOptions)
      : new AjvClass(strictOptions);
    addFormatsFunc(strictAjv);
    try {
      strictAjv.compile(schema as AnySchema);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Returns null if the data conforms to the schema described by schema (or if schema
   *  is null). Otherwise, returns a string describing the error.
   *
   * Once a schema object has compiled, its validator is reused, so a schema
   * object must not be changed after it has been passed here.
   *
   * 日本語
   * データが schema で記述されたスキーマに適合すれば（または schema が null なら）null を返す。
   * そうでなければエラーを説明する文字列を返す。
   *
   * スキーマオブジェクトが一度コンパイルされるとそのバリデーターは再利用されるので、
   * ここに渡したスキーマオブジェクトは以後変更してはならない。
   * 【補足】LLM のツール呼び出し引数の検証に使う主要な入口
   * （packages/core/src/tools/tools.ts の BaseDeclarativeTool.validateToolParams など）。
   * 注意点: 検証失敗時は data を「その場で（in place）」矯正して再検証するため、data が書き換わり得る。
   * また、スキーマがコンパイルできない場合は検証をスキップして null（成功扱い）を返す（fail-open）。
   */
  static validate(schema: unknown | undefined, data: unknown): string | null {
    if (!schema) {
      return null;
    }
    if (typeof data !== 'object' || data === null) {
      return 'Value of params must be an object';
    }

    const anySchema = schema as AnySchema;
    const validator = getValidator(anySchema);

    // Try to compile and validate; skip validation if schema can't be compiled.
    // This handles schemas using JSON Schema versions AJV doesn't support
    // (e.g., draft-2019-09, future versions).
    // This matches LenientJsonSchemaValidator behavior in mcp-client.ts.
    //
    // 日本語
    // コンパイルと検証を試み、スキーマをコンパイルできなければ検証をスキップする。
    // これは AJV が対応しない JSON Schema のバージョン（例: draft-2019-09 や将来のバージョン）を使う
    // スキーマへの対処である。mcp-client.ts の LenientJsonSchemaValidator の挙動と一致させている。
    let validate;
    try {
      validate = compileOnce(validator, anySchema);
    } catch (error) {
      // Schema compilation failed (unsupported version, invalid $ref, etc.)
      // Skip validation rather than blocking tool usage.
      // スキーマのコンパイルに失敗した（未対応のバージョン、不正な $ref など）。
      // ツールの利用を妨げるより、検証をスキップする。
      debugLogger.warn(
        `Failed to compile schema (${
          (schema as Record<string, unknown>)?.['$schema'] ?? '<no $schema>'
        }): ${error instanceof Error ? error.message : String(error)}. ` +
          'Skipping parameter validation.',
      );
      return null;
    }

    return validateWithCoercion(
      validator,
      validate,
      anySchema,
      data as Record<string, unknown>,
    );
  }

  /**
   * Compiles `schema` into a parameter validator of its own: a fresh Ajv
   * instance with the runtime options {@link validate} uses, so the validator
   * applies the same four-pass coercion and format rules. Unlike
   * {@link validate}, a schema that fails to compile is reported instead of
   * skipped, and no Ajv registry is shared with other schemas, so a schema
   * whose `$id` another schema already claimed is still enforced from its
   * first call. Asynchronous schemas (`$async`) are refused: callers read the
   * result synchronously.
   *
   * The returned function may coerce the `data` it is given, like
   * {@link validate}. `schema` must not be changed after this call.
   *
   * 日本語
   * `schema` を、それ専用のパラメーターバリデーターにコンパイルする: {@link validate} と同じ実行時オプションを
   * 持つ新しい Ajv インスタンスを使うので、同じ 4 段階の矯正と format 規則が適用される。
   * {@link validate} と異なり、コンパイルできないスキーマはスキップせず報告する。また Ajv のレジストリを
   * 他のスキーマと共有しないので、別のスキーマがすでに使った `$id` を持つスキーマでも最初の呼び出しから
   * 検証が効く。非同期スキーマ（`$async`）は拒否する: 呼び出し元は結果を同期的に読むため。
   *
   * 返される関数は、{@link validate} と同様に、渡された `data` を矯正（変更）することがある。
   * この呼び出し以降、`schema` を変更してはならない。
   * 【補足】戻り値は判別可能ユニオン: 成功なら { validate }、失敗なら { error }。
   * 呼び出し元: packages/core/src/agents/runtime/workflow-schema.ts。
   */
  static compileIsolated(
    schema: unknown,
  ):
    | { validate: (data: unknown) => string | null; error?: undefined }
    | { error: string } {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      return { error: 'schema must be a JSON object' };
    }
    const anySchema = schema as AnySchema;
    const validator: Ajv = isDraft2020Uri(
      (schema as { $schema?: unknown }).$schema,
    )
      ? new Ajv2020Class(ajvOptions)
      : new AjvClass(ajvOptions);
    addFormatsFunc(validator);
    let validate: ValidateFunction;
    try {
      validate = validator.compile(anySchema);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    if ((validate as { $async?: unknown }).$async === true) {
      return { error: 'asynchronous schemas ($async) are not supported' };
    }
    return {
      validate: (data) => {
        if (typeof data !== 'object' || data === null) {
          return 'Value of params must be an object';
        }
        return validateWithCoercion(
          validator,
          validate,
          anySchema,
          data as Record<string, unknown>,
        );
      },
    };
  }
}

/**
 * Validates `data`, and when it fails, applies the four coercion passes to it
 * in place and validates again. Returns the remaining error text, or null.
 *
 * 日本語
 * `data` を検証し、失敗した場合は 4 段階の矯正をその場で（in place）適用して再検証する。
 * 残ったエラーのテキスト、または null を返す。
 */
function validateWithCoercion(
  validator: Ajv,
  validate: ValidateFunction,
  anySchema: AnySchema,
  data: Record<string, unknown>,
): string | null {
  let valid = validate(data);
  if (!valid && validate.errors) {
    // --- Four-pass coercion ---
    //
    // The four passes run in a fixed order. Each pass targets a specific
    // class of model output error and is guarded by schema-aware skip logic
    // so it never coerces a value whose current type is already accepted.
    //
    // 1. fixBooleanValues  — "true"/"false" → true/false
    //    Runs first because string→boolean is the most common LLM error
    //    and is unambiguous: only triggers when schema accepts boolean.
    //
    // 2. fixStringValues   — number/boolean → string
    //    Runs second because it must see the post-pass-1 value. If pass 1
    //    coerced "true" → true and the schema accepts both boolean and
    //    string, pass 2 skips (boolean is already accepted). This prevents
    //    the boolean→string round-trip (Finding #5).
    //
    // 3. fixStringifiedJsonValues — '["a"]' → ["a"], '{"k":"v"}' → {k:"v"}
    //    Runs third; it only touches string values that look like JSON. By
    //    this point, plain strings are still strings (pass 2 only coerces
    //    non-strings), so pass 3 can safely parse without re-stringifying.
    //
    // 4. fixNumericValues  — "3"/"5.0" → 3/5.0
    //    Runs last. Only fires when the schema accepts integer/number and
    //    NOT string, which makes it mutually exclusive with pass 2 (pass 2
    //    requires string to be accepted). So it cannot round-trip pass 2's
    //    output, and it never sees pass 3's output (already an array/object,
    //    not a string).
    //
    // Invariant: passes 2–4 only coerce when the current type is NOT already
    // accepted. Pass 1 (boolean) coerces unconditionally when boolean is
    // accepted, because "true"/"false" strings are never intentional when
    // boolean is a valid type. The round-trip is prevented by pass 2 checking
    // typeIsAccepted before coercing.
    //
    // Adding a fifth pass or reordering requires verifying that the new pass
    // does not undo the work of earlier passes. See Finding #5 for a past
    // round-trip bug caused by violating this invariant.
    //
    // Coerce string boolean values ("true"/"false") to actual booleans
    //
    // 日本語
    // --- 4 段階の矯正（coercion） ---
    //
    // 4 つのパスは固定の順序で実行する。各パスはモデル出力の特定の種類の誤りを対象とし、
    // スキーマを考慮したスキップ判定で守られているので、現在の型がすでに受け入れられる値は決して矯正しない。
    //
    // 1. fixBooleanValues  — "true"/"false" → true/false
    //    最初に実行する。文字列 → 真偽値は LLM の最も多い誤りで、かつ曖昧さが無いため:
    //    スキーマが boolean を受け入れる場合にのみ発動する。
    //
    // 2. fixStringValues   — 数値/真偽値 → 文字列
    //    2 番目に実行する。パス 1 の後の値を見る必要があるため。パス 1 が "true" → true に矯正し、
    //    スキーマが boolean と string の両方を受け入れるなら、パス 2 はスキップする（boolean はすでに
    //    受け入れられている）。これにより boolean → string の往復（Finding #5）を防ぐ。
    //
    // 3. fixStringifiedJsonValues — '["a"]' → ["a"]、'{"k":"v"}' → {k:"v"}
    //    3 番目に実行する。JSON に見える文字列値だけを扱う。この時点で普通の文字列は文字列のまま
    //    （パス 2 は文字列以外しか矯正しない）なので、パス 3 は再文字列化を気にせず安全にパースできる。
    //
    // 4. fixNumericValues  — "3"/"5.0" → 3/5.0
    //    最後に実行する。スキーマが integer/number を受け入れ、かつ string を受け入れない場合にのみ発動する。
    //    これはパス 2（string の受け入れが必要）と互いに排他的になる。したがってパス 2 の出力を往復させる
    //    ことはなく、パス 3 の出力（すでに配列/オブジェクトで、文字列ではない）を見ることもない。
    //
    // 不変条件: パス 2〜4 は、現在の型がまだ受け入れられていない場合にのみ矯正する。パス 1（boolean）は、
    // boolean が受け入れられるなら無条件に矯正する。boolean が有効な型であるとき、"true"/"false" という
    // 文字列が意図的であることは無いため。往復はパス 2 が矯正前に typeIsAccepted を確認することで防がれる。
    //
    // 5 つ目のパスを追加したり順序を変えたりする場合は、新しいパスが先行パスの成果を打ち消さないことを
    // 検証する必要がある。この不変条件に違反したことで起きた過去の往復バグについては Finding #5 を参照。
    //
    // 文字列の真偽値（"true"/"false"）を実際の真偽値に矯正する
    // 【注意: 実装との差異】上の「パス 1 は boolean が受け入れられるなら無条件に矯正する」という説明に対し、
    // 現在の fixBooleanValues は「boolean を受け入れ、かつ string を受け入れない」場合にのみ矯正する
    // （文字列の "true" が正当な値であり得るため。fixBooleanValues 内のコメント参照）。
    // 【補足】各 fix* 関数は data を直接書き換える（戻り値なし）。矯正後に再検証し、それでも失敗すれば
    // Ajv のエラーテキスト（＋壊れた JSON 文字列の説明）を返す。このテキストはツール呼び出しエラーとして
    // モデルに返され、モデルが引数を直して再試行する手がかりになる。
    fixBooleanValues(
      data,
      anySchema as Record<string, unknown>,
      anySchema as Record<string, unknown>,
    );
    // Coerce non-string values to strings where the schema expects strings.
    // Some self-hosted LLMs return numbers or booleans for tool parameters
    // that expect strings (e.g., `old_string`, `content`).
    // スキーマが文字列を期待する箇所で、文字列以外の値を文字列に矯正する。
    // 一部のセルフホスト LLM は、文字列を期待するツール引数（例: `old_string`、`content`）に
    // 数値や真偽値を返す。
    fixStringValues(
      data,
      anySchema as Record<string, unknown>,
      anySchema as Record<string, unknown>,
    );
    // Coerce stringified JSON values (arrays/objects) back to their proper types.
    // Some LLMs serialize complex values as strings when the schema uses
    // anyOf/oneOf (e.g., '["url"]' instead of ["url"] for anyOf: [array, null]).
    // 文字列化された JSON 値（配列/オブジェクト）を本来の型に戻す。
    // 一部の LLM は、スキーマが anyOf/oneOf を使うと複合値を文字列としてシリアライズする
    // （例: anyOf: [array, null] に対して ["url"] ではなく '["url"]'）。
    fixStringifiedJsonValues(
      data,
      anySchema as Record<string, unknown>,
      anySchema as Record<string, unknown>,
    );
    // Coerce numeric strings ("3", "5.0") to actual numbers when the schema
    // expects integer/number. LLMs frequently emit numeric parameters as
    // strings which strict MCP servers (e.g. Playwright) reject.
    // スキーマが integer/number を期待するとき、数値の文字列（"3"、"5.0"）を実際の数値に矯正する。
    // LLM は数値の引数をよく文字列で出力し、厳格な MCP サーバー（例: Playwright）はそれを拒否する。
    fixNumericValues(data, anySchema as Record<string, unknown>);

    valid = validate(data);
    if (!valid && validate.errors) {
      return (
        validator.errorsText(validate.errors, { dataVar: 'params' }) +
        describeBrokenJsonStrings(validate.errors, data)
      );
    }
  }
  return null;
}

// 【補足】describeBrokenJsonStrings() が付け足す説明の区切り（見出し）。
const BROKEN_JSON_HINT_PREFIX = '\nMalformed JSON argument guidance:\n';

// 【補足】検証エラーメッセージから「壊れた JSON の説明」部分を取り除いた本体だけを返す。
// 呼び出し元: packages/core/src/core/coreToolScheduler.ts（検証エラーの再試行ループ検出）。
// 本体だけを「同じ誤りか」の判定キーにする（ツール名とこの本体の組ごとに再試行回数を数える）。
// 【推測】説明部分には失敗位置など試行ごとに変わり得る内容が含まれ、同じ誤りでも別カウントになるのを避けるため。
export function getSchemaValidationRetryMessage(message: string): string {
  const hintStart = message.indexOf(BROKEN_JSON_HINT_PREFIX);
  return hintStart === -1 ? message : message.slice(0, hintStart);
}

/**
 * Explains `type` errors on strings that hold broken JSON. Such a string is
 * usually an array or object the model wrote with a syntax error, which a
 * provider passed on as text (DashScope does so for buffered tool
 * arguments). "must be array" alone does not show that the text is the
 * problem, and the model resends the same text.
 *
 * 日本語
 * 壊れた JSON を保持する文字列に対する `type` エラーを説明する。そのような文字列は通常、モデルが
 * 構文エラー付きで書いた配列やオブジェクトであり、プロバイダーがそれをテキストのまま渡したものである
 * （DashScope はバッファリングしたツール引数でそうする）。"must be array" だけではテキスト自体が問題だと
 * 分からず、モデルは同じテキストを再送してしまう。
 * 【補足】手順: Ajv のエラーから「array/object を期待したのに型が違った」パスを集め、そこにある値が
 * `[` / `{` で始まる文字列で JSON.parse に失敗するなら、失敗位置付きの修正指示を英語で組み立てる。
 */
function describeBrokenJsonStrings(
  errors: ErrorObject[],
  data: Record<string, unknown>,
): string {
  const expectedByPath = new Map<string, Set<string>>();
  for (const error of errors) {
    if (error.keyword !== 'type') continue;
    const expected: unknown = error.params['type'];
    for (const type of Array.isArray(expected) ? expected : [expected]) {
      if (type !== 'array' && type !== 'object') continue;
      const types = expectedByPath.get(error.instancePath) ?? new Set<string>();
      types.add(type);
      expectedByPath.set(error.instancePath, types);
    }
  }

  const notes: string[] = [];
  // 【補足】instancePath は JSON Pointer（例: "/items/0/name"）。`~1` は `/`、`~0` は `~` のエスケープなので
  // 戻しながら data をたどり、問題の値を取り出す。
  for (const [instancePath, types] of expectedByPath) {
    let value: unknown = data;
    for (const part of instancePath.split('/').slice(1)) {
      if (typeof value !== 'object' || value === null) break;
      value = (value as Record<string, unknown>)[
        part.replace(/~1/g, '/').replace(/~0/g, '~')
      ];
    }
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text.startsWith('[') && !text.startsWith('{')) continue;
    try {
      JSON.parse(text);
    } catch (parseError) {
      const reason =
        parseError instanceof Error ? parseError.message : String(parseError);
      // V8 can quote input containing "position N" in errors with no offset.
      // V8 は、オフセットの無いエラーでも "position N" を含む入力をそのまま引用することがある。
      // 【補足】そのため末尾の厳密な形式 " at position N (line L column C)" にだけ一致させる。
      const position = Number(
        / at position (\d+) \(line \d+ column \d+\)$/.exec(reason)?.[1],
      );
      // Parser messages may contain the argument itself. Keep only the offset.
      // パーサーのメッセージには引数そのものが含まれ得る。オフセットだけを残す。
      const location =
        Number.isInteger(position) && position <= text.length
          ? ` at position ${position} in the trimmed text (zero-based UTF-16 offset)`
          : '';
      const expected = types.size === 2 ? 'array or object' : [...types][0];
      const failedAlternative = errors.some(
        (error) =>
          (error.keyword === 'anyOf' || error.keyword === 'oneOf') &&
          (instancePath === error.instancePath ||
            instancePath.startsWith(`${error.instancePath}/`)),
      );
      const condition = failedAlternative
        ? 'If the schema alternative requiring a structured value applies, fix'
        : 'Fix';
      notes.push(
        `params${instancePath} arrived as a string whose text is not valid JSON${location}. ` +
          `${condition} the JSON syntax and send it as a JSON ${expected}, not as a string.`,
      );
    }
  }
  return notes.length > 0 ? BROKEN_JSON_HINT_PREFIX + notes.join('\n') : '';
}

/**
 * Resolves a JSON Schema `$ref` pointer against a root schema.
 * Supports `#/definitions/X` and `#/$defs/X` fragment forms.
 * Returns null if the ref cannot be resolved.
 *
 * Guards against prototype pollution: only traverses own properties,
 * rejecting `__proto__`, `constructor`, `prototype`, and any non-own key.
 *
 * 日本語
 * JSON Schema の `$ref` ポインターをルートスキーマに対して解決する。
 * `#/definitions/X` と `#/$defs/X` 形式のフラグメントに対応する。
 * 解決できなければ null を返す。
 *
 * プロトタイプ汚染（prototype pollution）を防ぐ: 自身のプロパティ（own property）だけをたどり、
 * `__proto__`、`constructor`、`prototype` および自身のものでないキーをすべて拒否する。
 * 【補足】外部 URL や別ファイルへの $ref（`#/` で始まらないもの）は扱わない。
 */
function resolveRef(
  ref: string,
  rootSchema: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!ref.startsWith('#/')) return null;
  const parts = ref.slice(2).split('/');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let current: any = rootSchema;
  for (const rawPart of parts) {
    if (current == null || typeof current !== 'object') return null;
    // Decode RFC 6901 JSON Pointer escape sequences: ~1 → /, ~0 → ~
    // RFC 6901 の JSON Pointer のエスケープを復号する: ~1 → /、~0 → ~
    const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
    // Only traverse own properties — prevents __proto__/constructor/prototype
    // traversal that could resolve to Object.prototype or Function.prototype.
    // 自身のプロパティだけをたどる —— Object.prototype や Function.prototype に解決されかねない
    // __proto__/constructor/prototype のたどりを防ぐ。
    if (!Object.hasOwn(current, part)) return null;
    current = current[part];
  }
  if (
    current != null &&
    typeof current === 'object' &&
    !Array.isArray(current)
  ) {
    return current as Record<string, unknown>;
  }
  return null;
}

/**
 * Resolves a property schema by following `$ref` if present.
 * Loops on `$ref` resolution to handle multi-hop chains (e.g.,
 * `$defs/A → $defs/B → $defs/C`). Returns the original schema if
 * no `$ref` or if resolution fails. Depth limit prevents infinite
 * loops from circular `$ref`.
 *
 * 日本語
 * プロパティのスキーマに `$ref` があればたどって解決する。
 * 多段の連鎖（例: `$defs/A → $defs/B → $defs/C`）に対応するため `$ref` の解決をループする。
 * `$ref` が無い、または解決に失敗した場合は元のスキーマを返す。深さ制限（64）により、
 * 循環する `$ref` による無限ループを防ぐ。
 */
function resolvePropSchema(
  propSchema: Record<string, unknown> | undefined,
  rootSchema: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!propSchema) return undefined;
  let schema = propSchema;
  let depth = 0;
  while (typeof schema['$ref'] === 'string' && depth < 64) {
    depth++;
    const resolved = resolveRef(schema['$ref'] as string, rootSchema);
    if (!resolved) return propSchema;
    schema = resolved;
  }
  return schema;
}

/**
 * Resolves the effective schema for an element at the given index within
 * an array, considering both `prefixItems` (draft-2020-12 tuple validation)
 * and `items` (uniform element schema).
 *
 * - If `prefixItems` is present and `index < prefixItems.length`, returns
 *   the resolved schema from `prefixItems[index]`.
 * - Otherwise, if `items` is present, returns the resolved `items` schema.
 * - If neither applies, returns `undefined` (no schema constraint for this
 *   position — coercion should skip this element).
 *
 * 日本語
 * 配列内の指定インデックスの要素に対する実効スキーマを、`prefixItems`（draft-2020-12 のタプル検証）と
 * `items`（全要素共通のスキーマ）の両方を考慮して求める。
 *
 * - `prefixItems` があり `index < prefixItems.length` なら、`prefixItems[index]` を解決したスキーマを返す。
 * - そうでなく `items` があれば、解決した `items` スキーマを返す。
 * - どちらも当てはまらなければ `undefined` を返す（この位置にはスキーマ制約が無い —— 矯正はこの要素を
 *   スキップすべき）。
 */
function resolveArrayElementSchema(
  parentSchema: Record<string, unknown>,
  rootSchema: Record<string, unknown>,
  index: number,
): Record<string, unknown> | undefined {
  const prefixItems = parentSchema['prefixItems'] as
    | Array<Record<string, unknown>>
    | undefined;
  if (prefixItems && index < prefixItems.length) {
    const entry = prefixItems[index];
    if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
      return resolvePropSchema(entry, rootSchema);
    }
    return undefined;
  }
  const itemsSchema = parentSchema['items'] as
    | Record<string, unknown>
    | undefined;
  if (itemsSchema) {
    return resolvePropSchema(itemsSchema, rootSchema);
  }
  return undefined;
}

/**
 * Collects subschemas from composition keywords (allOf, anyOf, oneOf).
 * Used to find properties/additionalProperties/items buried inside
 * composition wrappers so coercion can recurse into nested objects.
 *
 * 日本語
 * 合成キーワード（allOf、anyOf、oneOf）からサブスキーマを集める。
 * 合成のラッパーの中に埋もれた properties/additionalProperties/items を見つけ、矯正が入れ子の
 * オブジェクトへ再帰できるようにするために使う。
 */
function getCompositionVariants(
  schema: Record<string, unknown>,
  rootSchema?: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const variants: Array<Record<string, unknown>> = [];
  for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
    const val = schema[keyword];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'object' && item != null && !Array.isArray(item)) {
          // Resolve $ref on each variant so callers see the effective schema
          // 呼び出し元が実効スキーマを見られるよう、各バリアントの $ref を解決する
          const resolved = rootSchema
            ? resolvePropSchema(item as Record<string, unknown>, rootSchema)
            : (item as Record<string, unknown>);
          if (resolved) variants.push(resolved);
        }
      }
    }
  }
  return variants;
}

/**
 * Checks if a schema (or any of its composition keyword variants) has
 * `properties` or `additionalProperties`, indicating it defines an
 * object type that coercion should recurse into.
 *
 * 日本語
 * スキーマ（またはその合成キーワードのバリアントのいずれか）が `properties` か `additionalProperties` を
 * 持つかを確認する。持つなら、矯正が再帰すべきオブジェクト型を定義していることを示す。
 */
function schemaHasObjectShape(
  schema: Record<string, unknown>,
  rootSchema?: Record<string, unknown>,
): boolean {
  if (schema['properties'] || schema['additionalProperties']) return true;
  for (const variant of getCompositionVariants(schema, rootSchema)) {
    if (variant['properties'] || variant['additionalProperties']) return true;
  }
  return false;
}

/**
 * Collects property schemas from both top-level `properties` and from
 * composition keyword variants (allOf/anyOf/oneOf). Returns a merged
 * map so coercion can look up schemas for keys defined at any level.
 *
 * 日本語
 * トップレベルの `properties` と、合成キーワードのバリアント（allOf/anyOf/oneOf）の両方から
 * プロパティのスキーマを集める。マージしたマップを返すので、矯正はどの階層で定義されたキーの
 * スキーマでも引ける。
 * 【補足】この JSDoc は下の getEffectiveProperties() の説明（間に DANGEROUS_PROP_KEYS 定数が挟まっている）。
 */
// Keys that, if assigned via bracket notation, would pollute the prototype
// chain of a plain object. A malicious MCP schema may include any of these
// as own keys in `properties` (e.g., via JSON.parse), and `merged[k] = v`
// would trigger the inherited setter, replacing the prototype.
//
// 日本語
// ブラケット記法で代入すると、普通のオブジェクトのプロトタイプチェーンを汚染してしまうキー。
// 悪意ある MCP スキーマは `properties` の自身のキーとしてこれらを含み得る（例: JSON.parse 経由）。
// その場合 `merged[k] = v` は継承されたセッターを起動し、プロトタイプを置き換えてしまう。
const DANGEROUS_PROP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getEffectiveProperties(
  schema: Record<string, unknown>,
  rootSchema?: Record<string, unknown>,
): Record<string, Record<string, unknown>> | undefined {
  // Use a null-prototype object so even a successful `__proto__` assignment
  // cannot mutate the prototype chain. `Object.create(null)` returns a plain
  // object with no inherited members, eliminating the attack surface.
  // プロトタイプが null のオブジェクトを使い、`__proto__` への代入が成功してもプロトタイプチェーンを
  // 変えられないようにする。`Object.create(null)` は継承メンバーを持たない素のオブジェクトを返すので、
  // 攻撃面を無くせる。
  const merged: Record<string, Record<string, unknown>> = Object.create(null);
  // Properties from composition variants (resolved $ref); filled first
  // so top-level properties can override on collision.
  // 合成バリアント（$ref 解決済み）のプロパティを先に埋め、衝突時はトップレベルのプロパティで
  // 上書きできるようにする。
  for (const variant of getCompositionVariants(schema, rootSchema)) {
    const variantProps = variant['properties'] as
      | Record<string, Record<string, unknown>>
      | undefined;
    if (variantProps) {
      for (const [k, v] of Object.entries(variantProps)) {
        if (DANGEROUS_PROP_KEYS.has(k)) continue;
        if (!Object.hasOwn(merged, k)) merged[k] = v;
      }
    }
  }
  // Top-level properties overwrite on collision (more specific)
  // 衝突時はトップレベルのプロパティで上書きする（より具体的なため）
  const topProps = schema['properties'] as
    | Record<string, Record<string, unknown>>
    | undefined;
  if (topProps) {
    for (const [k, v] of Object.entries(topProps)) {
      if (DANGEROUS_PROP_KEYS.has(k)) continue;
      merged[k] = v;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Returns the set of JSON Schema types that a property accepts,
 * considering `type`, `anyOf`, `oneOf`, `allOf`, and `$ref` keywords.
 * Recurses into nested composition keywords to resolve types.
 *
 * Note: `allOf` is treated as a type union (same as `anyOf`/`oneOf`)
 * rather than intersection. This is semantically imprecise but safe —
 * the bias is toward under-coercion (leaving values unchanged), and
 * re-validation via Ajv catches any incorrect results.
 *
 * Depth limit prevents stack overflow from circular `$ref` or deeply
 * nested composition keywords (e.g., 10,000 levels of `anyOf`).
 *
 * Memoization: results are cached by resolved-schema object identity within a
 * single recursive descent. A compact schema can describe an exponentially
 * branching type tree through `$ref` — e.g. `$defs/Dn → anyOf: [{$ref:Dn-1},
 * {$ref:Dn-1}]`. Without memoization each shared `$defs/Dk` target is
 * re-traversed once per path that reaches it, giving O(2^depth) calls (measured
 * ~9s at depth 24). Because every `{$ref:Dk}` literal resolves to the *same*
 * `Dk` object, keying the cache on the resolved object (not the input) lets all
 * those paths share one computation, collapsing the descent to O(depth). The
 * cache is created fresh per top-level entry (default param), so it never grows
 * unbounded or leaks across `validate()` calls.
 *
 * 日本語
 * プロパティが受け入れる JSON Schema の型の集合を、`type`、`anyOf`、`oneOf`、`allOf`、`$ref` を考慮して返す。
 * 型を解決するため、入れ子の合成キーワードにも再帰する。
 *
 * 注意: `allOf` は共通部分（intersection）ではなく型の和（`anyOf`/`oneOf` と同じ）として扱う。
 * 意味的には不正確だが安全である —— 矯正を控えめにする（値を変えずに残す）方向に偏り、
 * 誤った結果は Ajv による再検証で捕まるため。
 *
 * 深さ制限により、循環する `$ref` や深く入れ子になった合成キーワード（例: 10,000 段の `anyOf`）による
 * スタックオーバーフローを防ぐ。
 *
 * メモ化: 結果は、1 回の再帰下降の中で、解決後のスキーマオブジェクトの同一性をキーにキャッシュされる。
 * コンパクトなスキーマでも `$ref` を通じて指数的に分岐する型ツリーを記述できる —— 例:
 * `$defs/Dn → anyOf: [{$ref:Dn-1}, {$ref:Dn-1}]`。メモ化が無いと、共有される各 `$defs/Dk` は
 * そこへ到達する経路ごとに走査し直され、O(2^depth) 回の呼び出しになる（深さ 24 で約 9 秒を計測）。
 * すべての `{$ref:Dk}` リテラルは「同じ」`Dk` オブジェクトに解決されるので、入力ではなく解決後の
 * オブジェクトをキャッシュのキーにすれば、それらの経路が 1 回の計算を共有でき、下降は O(depth) に縮む。
 * キャッシュはトップレベルの呼び出しごとに新規作成される（既定引数）ので、際限なく増えたり
 * `validate()` 呼び出し間で漏れたりすることはない。
 * 【補足】戻り値 null は「型情報が無い（enum のみ・const のみ・空スキーマ・解決不能）」を意味し、
 * 各 fix* 関数はその場合矯正しない。
 */
function getAcceptedTypes(
  propSchema: Record<string, unknown>,
  rootSchema?: Record<string, unknown>,
  depth = 0,
  // Keyed by the *resolved* schema object. Default-evaluated per top-level call
  // (callers omit it), so memoization is scoped to a single recursive descent.
  // 「解決後の」スキーマオブジェクトをキーにする。トップレベルの呼び出しごとに既定値が評価される
  // （呼び出し元は省略する）ので、メモ化の範囲は 1 回の再帰下降に限られる。
  // 【補足】JS の既定引数は Java と違い「呼び出しのたびに」評価されるため、毎回新しい WeakMap になる。
  cache: WeakMap<Record<string, unknown>, Set<string> | null> = new WeakMap(),
): Set<string> | null {
  // Guard against stack overflow from circular $ref or deeply nested
  // composition keywords. 64 levels is far more than any real schema needs.
  // 循環する $ref や深く入れ子の合成キーワードによるスタックオーバーフローを防ぐ。
  // 64 段は実際のスキーマが必要とするよりはるかに多い。
  if (depth > 64) return null;

  let schema = propSchema;

  // Resolve $ref chain using resolvePropSchema (handles multi-hop chains
  // like $defs/A → $defs/B → $defs/C → {type: 'string'}).
  // resolvePropSchema で $ref の連鎖を解決する（$defs/A → $defs/B → $defs/C → {type: 'string'} の
  // ような多段の連鎖に対応）。
  if (typeof schema['$ref'] === 'string' && rootSchema) {
    const resolved = resolvePropSchema(propSchema, rootSchema);
    if (!resolved || typeof resolved['$ref'] === 'string') {
      // Unresolvable or partially-resolved $ref chain — skip coercion
      // 解決できない、または途中までしか解決できない $ref の連鎖 —— 矯正をスキップする
      return null;
    }
    schema = resolved;
  }

  // Memoize on the resolved object. Only objects are valid WeakMap keys, so
  // boolean / primitive schemas (e.g. JSON Schema `items: true`) bypass the
  // cache — they are leaf schemas with no composition recursion to memoize.
  // A cache miss returns `undefined`; a cached `null` (schema accepts no typed
  // value) returns `null`, so the `!== undefined` check keeps both distinct.
  //
  // 日本語
  // 解決後のオブジェクトでメモ化する。WeakMap のキーにできるのはオブジェクトだけなので、真偽値や
  // プリミティブのスキーマ（例: JSON Schema の `items: true`）はキャッシュを通らない —— これらは
  // 合成の再帰を持たない葉のスキーマで、メモ化するものが無い。
  // キャッシュミスは `undefined` を返し、キャッシュ済みの `null`（型付きの値を受け入れないスキーマ）は
  // `null` を返すので、`!== undefined` のチェックで両者を区別できる。
  const cacheable = typeof schema === 'object' && schema !== null;
  if (cacheable) {
    const cached = cache.get(schema);
    if (cached !== undefined) return cached;
  }

  const types = new Set<string>();

  if (typeof schema === 'object' && schema !== null) {
    if (typeof schema['type'] === 'string') {
      types.add(schema['type'] as string);
    } else if (Array.isArray(schema['type'])) {
      for (const t of schema['type'] as string[]) {
        types.add(t);
      }
    }

    for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
      const variants = schema[keyword];
      if (Array.isArray(variants)) {
        for (const variant of variants as Array<Record<string, unknown>>) {
          const nested = getAcceptedTypes(
            variant,
            rootSchema,
            depth + 1,
            cache,
          );
          if (nested) {
            for (const t of nested) {
              types.add(t);
            }
          }
        }
      }
    }
  }

  const result = types.size > 0 ? types : null;
  if (cacheable) cache.set(schema, result);
  return result;
}

/**
 * Maps a JavaScript value to its closest JSON Schema type name.
 * Used to check whether a value already satisfies the schema before coercing.
 *
 * 日本語
 * JavaScript の値を、最も近い JSON Schema の型名に対応付ける。
 * 矯正する前に、値がすでにスキーマを満たしているかを確認するために使う。
 */
function valueToSchemaType(value: unknown): string | null {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'bigint') return 'integer';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null; // NaN/Infinity — don't coerce （NaN/Infinity は矯正しない）
    return Number.isInteger(value) ? 'integer' : 'number';
  }
  if (typeof value === 'string') return 'string';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  return null;
}

/**
 * Checks whether a JSON Schema type is accepted by the given set.
 * Handles the integer/number subtype relationship: in JSON Schema,
 * `integer` is a subtype of `number`, so a value of type `integer`
 * is valid when the schema accepts `number`.
 *
 * 日本語
 * JSON Schema の型が、与えられた集合で受け入れられるかを確認する。
 * integer/number の部分型関係を扱う: JSON Schema では `integer` は `number` の部分型なので、
 * スキーマが `number` を受け入れるなら `integer` 型の値も有効である。
 */
function typeIsAccepted(valueType: string, accepted: Set<string>): boolean {
  if (accepted.has(valueType)) return true;
  // integer is a subtype of number
  // integer は number の部分型
  if (valueType === 'integer' && accepted.has('number')) return true;
  return false;
}

/**
 * Coerces stringified JSON elements in a primitive array.
 * Used as a helper for arrays of arrays (e.g., `[[1], ["[2]"]]`).
 *
 * `key` is the owning object property name, used only for debug-log context so
 * coercions inside nested arrays are visible alongside the sibling functions.
 *
 * 日本語
 * プリミティブ配列中の、文字列化された JSON 要素を矯正する。
 * 配列の配列（例: `[[1], ["[2]"]]`）向けのヘルパーとして使う。
 *
 * `key` は所有するオブジェクトのプロパティ名で、デバッグログの文脈にのみ使う。入れ子の配列内での
 * 矯正も、兄弟関数のログと並べて見えるようにするため。
 */
function fixStringifiedJsonValuesInArray(
  array: unknown[],
  itemsSchema: Record<string, unknown>,
  root: Record<string, unknown>,
  key: string,
) {
  // Tuple validation: per-element schema resolution
  // タプル検証: 要素ごとにスキーマを解決する
  if (Array.isArray(itemsSchema['prefixItems'])) {
    for (let i = 0; i < array.length; i++) {
      const elSchema = resolveArrayElementSchema(itemsSchema, root, i);
      if (!elSchema) continue;
      const item = array[i];
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (
        (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
        (trimmed.startsWith('{') && trimmed.endsWith('}'))
      ) {
        const elAccepted = getAcceptedTypes(elSchema, root);
        if (elAccepted && !elAccepted.has('string')) {
          try {
            const parsed = JSON.parse(trimmed);
            const parsedType = Array.isArray(parsed) ? 'array' : typeof parsed;
            if (elAccepted.has(parsedType)) {
              debugLogger.debug(
                `coercion: ${key}[${i}] = ${String(item)} → ${JSON.stringify(parsed)} (accepted: ${[...elAccepted].join('|')})`,
              );
              array[i] = parsed;
            }
          } catch {
            // Not valid JSON — leave unchanged
            // 有効な JSON ではない —— 変更せずに残す
          }
        }
      }
    }
    return;
  }

  // Uniform items schema — callers pass the array-level schema for each
  // sub-array element (e.g. {type: "array", items: {type: "object"}}).
  // getAcceptedTypes on that outer schema would return {array} and never
  // match parsed objects/primitives. Drill into .items to reach the
  // element-level schema first.
  //
  // 日本語
  // 全要素共通の items スキーマ —— 呼び出し元は各サブ配列要素に対して配列レベルのスキーマを渡す
  // （例: {type: "array", items: {type: "object"}}）。その外側のスキーマに getAcceptedTypes を使うと
  // {array} が返り、パースしたオブジェクトやプリミティブに決して一致しない。まず .items に潜って
  // 要素レベルのスキーマに到達する。
  const resolvedItems = resolvePropSchema(itemsSchema, root);
  if (!resolvedItems) return;
  const innerItems = resolvedItems['items'] as
    | Record<string, unknown>
    | undefined;
  const resolvedInner = innerItems
    ? resolvePropSchema(innerItems, root)
    : undefined;
  const itemsAccepted = resolvedInner
    ? getAcceptedTypes(resolvedInner, root)
    : null;
  if (!itemsAccepted || itemsAccepted.has('string')) return;

  for (let i = 0; i < array.length; i++) {
    const item = array[i];
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (
      (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
      (trimmed.startsWith('{') && trimmed.endsWith('}'))
    ) {
      try {
        const parsed = JSON.parse(trimmed);
        const parsedType = Array.isArray(parsed) ? 'array' : typeof parsed;
        if (itemsAccepted.has(parsedType)) {
          debugLogger.debug(
            `coercion: ${key}[${i}] = ${String(item)} → ${JSON.stringify(parsed)} (accepted: ${[...itemsAccepted].join('|')})`,
          );
          array[i] = parsed;
        }
      } catch {
        // Not valid JSON — leave unchanged
        // 有効な JSON ではない —— 変更せずに残す
      }
    }
  }
}

/**
 * Coerces stringified JSON values back to their proper types.
 * Some LLMs serialize arrays/objects as JSON strings when the schema uses
 * anyOf/oneOf with mixed types (e.g., `list[str] | None` in Python becomes
 * `anyOf: [{type: "array"}, {type: "null"}]`). The model may return
 * '["url"]' (a string) instead of ["url"] (an actual array).
 *
 * This function parses such strings back to their intended type when:
 * 1. The value is a string starting with `[` or `{`
 * 2. The schema accepts array or object but not string
 * 3. The parsed result matches one of the accepted types
 *
 * Recurses into nested objects so that deeply nested stringified values
 * are also repaired.
 *
 * 日本語
 * 文字列化された JSON 値を本来の型に戻す。
 * 一部の LLM は、スキーマが型の混在した anyOf/oneOf を使うとき（例: Python の `list[str] | None` は
 * `anyOf: [{type: "array"}, {type: "null"}]` になる）、配列/オブジェクトを JSON 文字列として
 * シリアライズする。モデルは ["url"]（実際の配列）ではなく '["url"]'（文字列）を返すことがある。
 *
 * この関数は、次の場合にそのような文字列を意図された型へパースし直す:
 * 1. 値が `[` または `{` で始まる文字列である
 * 2. スキーマが array または object を受け入れ、string は受け入れない
 * 3. パース結果が受け入れられる型のいずれかに一致する
 *
 * 深く入れ子になった文字列化値も修復されるよう、入れ子のオブジェクトへ再帰する。
 * 【補足】data のプロパティごとに、(a) オブジェクトなら再帰、(b) 配列なら要素ごと（タプル / 共通 items /
 * 配列の配列 / プリミティブ配列で分岐）に処理、(c) 文字列ならパースを試みる、の 3 通りに分岐する。
 */
function fixStringifiedJsonValues(
  data: Record<string, unknown>,
  schema: Record<string, unknown>,
  rootSchema?: Record<string, unknown>,
  depth = 0,
) {
  // Guard against stack overflow from deeply nested data (e.g. recursive
  // additionalProperties schemas with matching deep data from LLMs).
  // 深く入れ子になったデータによるスタックオーバーフローを防ぐ（例: 再帰的な additionalProperties
  // スキーマに、LLM がそれに合わせた深いデータを返した場合）。
  if (depth > 64) return;
  const root = rootSchema ?? schema;
  const properties = getEffectiveProperties(schema, root);
  if (!properties && !schema['additionalProperties']) return;

  for (const key of Object.keys(data)) {
    const value = data[key];
    const additionalProps = schema['additionalProperties'];
    const propSchema =
      properties?.[key] ??
      (typeof additionalProps === 'object' && additionalProps !== null
        ? (additionalProps as Record<string, unknown>)
        : undefined);
    if (!propSchema) continue;

    // Resolve $ref so we get the effective schema for recursion decisions.
    // 再帰するかどうかの判断に実効スキーマを使えるよう、$ref を解決する。
    const resolved = resolvePropSchema(
      propSchema as Record<string, unknown>,
      root,
    );
    if (!resolved) continue;

    // Recurse into nested objects
    // 入れ子のオブジェクトへ再帰する
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      if (schemaHasObjectShape(resolved, root)) {
        fixStringifiedJsonValues(
          value as Record<string, unknown>,
          resolved,
          root,
          depth + 1,
        );
      }
      continue;
    }

    // Recurse into arrays
    // 配列へ再帰する
    if (Array.isArray(value)) {
      if (Array.isArray(resolved['prefixItems'])) {
        // Tuple validation (prefixItems): per-element schema resolution
        // タプル検証（prefixItems）: 要素ごとにスキーマを解決する
        for (let i = 0; i < value.length; i++) {
          const elSchema = resolveArrayElementSchema(resolved, root, i);
          if (!elSchema) continue;
          const item = value[i];

          if (
            typeof item === 'object' &&
            item !== null &&
            !Array.isArray(item)
          ) {
            if (schemaHasObjectShape(elSchema, root)) {
              fixStringifiedJsonValues(
                item as Record<string, unknown>,
                elSchema,
                root,
                depth + 1,
              );
            }
          } else if (Array.isArray(item)) {
            if (
              elSchema['type'] === 'array' ||
              elSchema['items'] ||
              elSchema['prefixItems']
            ) {
              fixStringifiedJsonValuesInArray(item, elSchema, root, key);
            }
          } else if (typeof item === 'string') {
            const elAccepted = getAcceptedTypes(elSchema, root);
            if (elAccepted && !elAccepted.has('string')) {
              const trimmed = item.trim();
              if (
                (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
                (trimmed.startsWith('{') && trimmed.endsWith('}'))
              ) {
                try {
                  const parsed = JSON.parse(trimmed);
                  const parsedType = Array.isArray(parsed)
                    ? 'array'
                    : typeof parsed;
                  if (elAccepted.has(parsedType)) {
                    debugLogger.debug(
                      `coercion: ${key}[${i}] = ${String(item)} → ${JSON.stringify(parsed)} (accepted: ${[...elAccepted].join('|')})`,
                    );
                    value[i] = parsed;
                  }
                } catch {
                  // Not valid JSON — leave unchanged
                  // 有効な JSON ではない —— 変更せずに残す
                }
              }
            }
          }
        }
      } else {
        // Uniform items schema
        // 全要素共通の items スキーマ
        const itemsSchema = resolved['items'] as
          | Record<string, unknown>
          | undefined;
        if (itemsSchema) {
          // Resolve $ref on items schema too
          // items スキーマの $ref も解決する
          const resolvedItems = resolvePropSchema(itemsSchema, root);
          if (!resolvedItems) continue;
          if (schemaHasObjectShape(resolvedItems, root)) {
            // Array of objects — recurse into each item; also attempt
            // JSON.parse on string elements that look like stringified objects
            // (matches the prefixItems branch behaviour).
            // オブジェクトの配列 —— 各要素へ再帰する。さらに、文字列化されたオブジェクトに見える
            // 文字列要素には JSON.parse を試みる（prefixItems 分岐の挙動に合わせている）。
            const itemsAccepted = getAcceptedTypes(resolvedItems, root);
            for (let i = 0; i < value.length; i++) {
              const item = value[i];
              if (
                typeof item === 'object' &&
                item !== null &&
                !Array.isArray(item)
              ) {
                fixStringifiedJsonValues(
                  item as Record<string, unknown>,
                  resolvedItems,
                  root,
                  depth + 1,
                );
              } else if (
                typeof item === 'string' &&
                itemsAccepted &&
                !itemsAccepted.has('string')
              ) {
                const trimmed = item.trim();
                if (
                  (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
                  (trimmed.startsWith('[') && trimmed.endsWith(']'))
                ) {
                  try {
                    const parsed = JSON.parse(trimmed);
                    if (
                      itemsAccepted.has(
                        Array.isArray(parsed) ? 'array' : typeof parsed,
                      )
                    ) {
                      debugLogger.debug(
                        `coercion: ${key}[${i}] = ${String(item)} → ${JSON.stringify(parsed)} (accepted: ${[...itemsAccepted].join('|')})`,
                      );
                      value[i] = parsed;
                    }
                  } catch {
                    // Not valid JSON — leave unchanged
                    // 有効な JSON ではない —— 変更せずに残す
                  }
                }
              }
            }
          } else if (
            resolvedItems['type'] === 'array' ||
            resolvedItems['items'] ||
            resolvedItems['prefixItems']
          ) {
            // Array of arrays — recurse into each sub-array
            // 配列の配列 —— 各サブ配列へ再帰する
            for (const subArray of value) {
              if (Array.isArray(subArray)) {
                fixStringifiedJsonValuesInArray(
                  subArray,
                  resolvedItems,
                  root,
                  key,
                );
              }
            }
          } else {
            // Array of primitives — try to parse stringified JSON elements
            // プリミティブの配列 —— 文字列化された JSON 要素のパースを試みる
            const itemsAccepted = getAcceptedTypes(resolvedItems, root);
            if (itemsAccepted && !itemsAccepted.has('string')) {
              for (let i = 0; i < value.length; i++) {
                const item = value[i];
                if (typeof item !== 'string') continue;
                const trimmed = item.trim();
                if (
                  (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
                  (trimmed.startsWith('{') && trimmed.endsWith('}'))
                ) {
                  try {
                    const parsed = JSON.parse(trimmed);
                    const parsedType = Array.isArray(parsed)
                      ? 'array'
                      : typeof parsed;
                    if (itemsAccepted.has(parsedType)) {
                      debugLogger.debug(
                        `coercion: ${key}[${i}] = ${String(item)} → ${JSON.stringify(parsed)} (accepted: ${[...itemsAccepted].join('|')})`,
                      );
                      value[i] = parsed;
                    }
                  } catch {
                    // Not valid JSON — leave unchanged
                    // 有効な JSON ではない —— 変更せずに残す
                  }
                }
              }
            }
          }
        }
      }
      continue;
    }

    if (typeof value !== 'string') continue;

    const trimmed = value.trim();
    if (
      (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
      (trimmed.startsWith('{') && trimmed.endsWith('}'))
    ) {
      const accepted = getAcceptedTypes(resolved, root);
      if (!accepted) continue;
      // Only coerce if the schema does NOT accept string — otherwise the
      // string value may be intentional.
      // スキーマが string を受け入れない場合にのみ矯正する —— 受け入れるなら、その文字列値は
      // 意図的なものかもしれない。
      if (accepted.has('string')) continue;
      if (!accepted.has('array') && !accepted.has('object')) {
        continue;
      }

      try {
        const parsed = JSON.parse(trimmed);
        const parsedType = Array.isArray(parsed) ? 'array' : typeof parsed;
        if (accepted.has(parsedType)) {
          debugLogger.debug(
            `coercion: ${key} = ${String(value)} → ${JSON.stringify(parsed)} (accepted: ${[...accepted].join('|')})`,
          );
          data[key] = parsed;
        }
      } catch {
        // Not valid JSON — leave the value unchanged
        // 有効な JSON ではない —— 値を変更せずに残す
      }
    }
  }
}

/**
 * Coerces string numeric values to actual numbers.
 * LLMs frequently emit numeric parameters as strings (e.g. `{"depth": "3"}`)
 * which strict MCP servers (e.g. Playwright) reject with schema validation
 * errors like "params/depth must be number".
 *
 * Only coerces when:
 * 1. The value is a string that looks like a clean number
 * 2. The schema accepts integer/number but NOT string
 *
 * 日本語
 * 数値の文字列を実際の数値に矯正する。
 * LLM は数値の引数を文字列で出力することが多く（例: `{"depth": "3"}`）、厳格な MCP サーバー
 * （例: Playwright）は "params/depth must be number" のようなスキーマ検証エラーでそれを拒否する。
 *
 * 次の場合にのみ矯正する:
 * 1. 値が、きれいな数値に見える文字列である（`-?\d+(\.\d+)?`）
 * 2. スキーマが integer/number を受け入れ、string は受け入れない
 * 【補足】他の fix* 関数と異なり rootSchema を受け取らず、`properties` と `items` だけをたどる
 * （additionalProperties や合成キーワード内の properties の先へは降りない。また getAcceptedTypes に
 * rootSchema を渡さないため $ref は解決されず、$ref だけの子スキーマでは矯正しない。
 * 葉のスキーマの type / anyOf / oneOf / allOf は getAcceptedTypes で考慮される）。
 * data が配列のときは items のスキーマを、オブジェクトのときは properties[key] を子スキーマとして使う。
 */
function fixNumericValues(
  data: Record<string, unknown>,
  schema: Record<string, unknown>,
) {
  const properties = schema['properties'] as
    | Record<string, Record<string, unknown>>
    | undefined;
  const items = schema['items'] as Record<string, unknown> | undefined;

  for (const key of Object.keys(data)) {
    if (!(key in data)) continue;
    const value = data[key];
    const childSchema = Array.isArray(data) ? items : properties?.[key];

    if (typeof value === 'object' && value !== null) {
      fixNumericValues(value as Record<string, unknown>, childSchema ?? {});
      continue;
    }

    if (typeof value !== 'string') continue;

    const accepted = childSchema ? getAcceptedTypes(childSchema) : null;
    if (!accepted || accepted.has('string')) continue;
    const wantsInteger = accepted.has('integer');
    const wantsNumber = accepted.has('number');
    if (!wantsInteger && !wantsNumber) continue;

    const trimmed = value.trim();
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) continue;

    const num = parseFloat(trimmed);
    // Reject non-integer values (e.g. "5.5") for integer-only schemas so the
    // LLM self-corrects. Whole-number decimals (e.g. "3.0") still coerce.
    // integer のみのスキーマでは整数でない値（例: "5.5"）を拒否し（矯正しない）、LLM に自己修正させる。
    // 整数値の小数表記（例: "3.0"）は引き続き矯正する。
    if (wantsInteger && !wantsNumber && num % 1 !== 0) continue;

    const parsed = wantsNumber ? num : parseInt(trimmed, 10);
    if (Number.isFinite(parsed)) {
      data[key] = parsed;
    }
  }
}

/**
 * Coerces string boolean values ("true"/"false") to actual booleans.
 * This handles cases where LLMs return "true"/"false" strings instead of boolean values,
 * which is common with self-hosted LLMs.
 *
 * Only coerces when the schema explicitly accepts boolean type (via `type`, `anyOf`,
 * `oneOf`, or `allOf`). Schemas without type info (enum-only, const-only) are left
 * untouched to avoid corrupting legitimate string values.
 *
 * Handles nested objects and arrays by recursing with the appropriate sub-schema.
 * Does NOT recurse blindly into objects whose schema lacks `properties` — this
 * prevents unconditional coercion on fields with unknown types.
 *
 * 日本語
 * 文字列の真偽値（"true"/"false"）を実際の真偽値に矯正する。
 * LLM が真偽値の代わりに "true"/"false" の文字列を返すケースに対処する。これはセルフホストの LLM でよくある。
 *
 * スキーマが（`type`、`anyOf`、`oneOf`、`allOf` を通じて）明示的に boolean 型を受け入れる場合にのみ
 * 矯正する。型情報の無いスキーマ（enum のみ、const のみ）は、正当な文字列値を壊さないよう手を付けない。
 *
 * 入れ子のオブジェクトや配列は、適切なサブスキーマで再帰して処理する。
 * スキーマが `properties` を持たないオブジェクトへやみくもに再帰「しない」—— これにより、型が不明な
 * フィールドに対する無条件の矯正を防ぐ。
 * 【補足】大文字小文字は区別しない（"TRUE" も矯正対象）。
 */
function fixBooleanValues(
  data: Record<string, unknown>,
  schema: Record<string, unknown>,
  rootSchema?: Record<string, unknown>,
  depth = 0,
) {
  // Guard against stack overflow from deeply nested data.
  // 深く入れ子になったデータによるスタックオーバーフローを防ぐ。
  if (depth > 64) return;
  const root = rootSchema ?? schema;
  const properties = getEffectiveProperties(schema, root);
  if (!properties && !schema['additionalProperties']) return;

  for (const key of Object.keys(data)) {
    const value = data[key];
    const additionalProps = schema['additionalProperties'];
    const propSchema =
      properties?.[key] ??
      (typeof additionalProps === 'object' && additionalProps !== null
        ? (additionalProps as Record<string, unknown>)
        : undefined);

    // Resolve $ref so we get the effective schema for recursion decisions.
    // 再帰するかどうかの判断に実効スキーマを使えるよう、$ref を解決する。
    const resolved = propSchema
      ? resolvePropSchema(propSchema as Record<string, unknown>, root)
      : undefined;

    if (typeof value === 'object' && value !== null) {
      if (Array.isArray(value)) {
        if (Array.isArray(resolved?.['prefixItems'])) {
          // Tuple validation (prefixItems): per-element schema resolution
          // タプル検証（prefixItems）: 要素ごとにスキーマを解決する
          for (let i = 0; i < value.length; i++) {
            const elSchema = resolveArrayElementSchema(resolved!, root, i);
            if (!elSchema) continue;
            const item = value[i];

            if (
              typeof item === 'object' &&
              item !== null &&
              !Array.isArray(item)
            ) {
              if (schemaHasObjectShape(elSchema, root)) {
                fixBooleanValues(
                  item as Record<string, unknown>,
                  elSchema,
                  root,
                  depth + 1,
                );
              }
            } else if (typeof item === 'string') {
              const elAccepted = getAcceptedTypes(elSchema, root);
              // Same string-guard as the scalar path: don't coerce a
              // legitimate string when the element also accepts string.
              // スカラーの経路と同じ文字列ガード: 要素が string も受け入れるなら、正当な文字列を矯正しない。
              if (elAccepted?.has('boolean') && !elAccepted.has('string')) {
                const lower = item.toLowerCase();
                if (lower === 'true' || lower === 'false') {
                  debugLogger.debug(
                    `coercion: ${key}[${i}] = ${JSON.stringify(item)} → ${lower === 'true'} (accepted: ${[...elAccepted].join('|')})`,
                  );
                  value[i] = lower === 'true';
                }
              }
            }
          }
        } else {
          // Uniform items schema
          // 全要素共通の items スキーマ
          const itemsSchema = resolved?.['items'] as
            | Record<string, unknown>
            | undefined;
          if (itemsSchema) {
            // Resolve $ref on items schema too
            // items スキーマの $ref も解決する
            const resolvedItems = resolvePropSchema(itemsSchema, root);
            if (!resolvedItems) continue;
            if (schemaHasObjectShape(resolvedItems, root)) {
              // Array of objects — recurse into each item
              // オブジェクトの配列 —— 各要素へ再帰する
              for (const item of value) {
                if (
                  typeof item === 'object' &&
                  item !== null &&
                  !Array.isArray(item)
                ) {
                  fixBooleanValues(
                    item as Record<string, unknown>,
                    resolvedItems,
                    root,
                    depth + 1,
                  );
                }
              }
            } else {
              // Array of primitives — coerce "true"/"false" strings when
              // the items schema accepts boolean (and not also string).
              // プリミティブの配列 —— items スキーマが boolean を受け入れる（かつ string は受け入れない）
              // 場合に、"true"/"false" の文字列を矯正する。
              const itemsAccepted = getAcceptedTypes(resolvedItems, root);
              if (
                itemsAccepted?.has('boolean') &&
                !itemsAccepted.has('string')
              ) {
                for (let i = 0; i < value.length; i++) {
                  const item = value[i];
                  if (typeof item === 'string') {
                    const lower = item.toLowerCase();
                    if (lower === 'true' || lower === 'false') {
                      debugLogger.debug(
                        `coercion: ${key}[${i}] = ${JSON.stringify(item)} → ${lower === 'true'} (accepted: ${[...itemsAccepted].join('|')})`,
                      );
                      value[i] = lower === 'true';
                    }
                  }
                }
              }
            }
          }
        }
      } else {
        // Recurse into nested objects only when we have a sub-schema with
        // properties or additionalProperties (including via composition
        // keywords). Do NOT recurse blindly — avoids corrupting string
        // values in objects whose schema doesn't define property types.
        // properties または additionalProperties を持つ（合成キーワード経由も含む）サブスキーマがある
        // 場合にのみ、入れ子のオブジェクトへ再帰する。やみくもに再帰しない —— スキーマがプロパティの型を
        // 定義していないオブジェクト内の文字列値を壊さないため。
        if (resolved && schemaHasObjectShape(resolved, root)) {
          fixBooleanValues(
            value as Record<string, unknown>,
            resolved,
            root,
            depth + 1,
          );
        }
      }
      continue;
    }

    if (typeof value === 'string') {
      const lower = value.toLowerCase();
      if (lower !== 'true' && lower !== 'false') continue;

      // Only coerce when the schema explicitly accepts boolean AND does NOT
      // also accept string. If getAcceptedTypes returns null (no type info —
      // enum-only, const-only, or empty schemas), or if string is also
      // accepted, skip: the value is a legitimate string ("true"/"false" as
      // text, e.g. an old_string argument) and coercing it to a boolean would
      // corrupt the tool call. Mirrors fixStringValues / fixStringifiedJsonValues
      // and main's pre-existing guard.
      //
      // 日本語
      // スキーマが boolean を明示的に受け入れ、かつ string は受け入れない場合にのみ矯正する。
      // getAcceptedTypes が null を返す（型情報なし —— enum のみ、const のみ、空のスキーマ）場合や、
      // string も受け入れられる場合はスキップする: その値は正当な文字列（テキストとしての "true"/"false"、
      // 例えば old_string 引数）であり、真偽値に矯正するとツール呼び出しを壊してしまう。
      // fixStringValues / fixStringifiedJsonValues、および main ブランチに以前からあったガードと揃えている。
      const accepted = resolved ? getAcceptedTypes(resolved, root) : null;
      if (accepted?.has('boolean') && !accepted.has('string')) {
        debugLogger.debug(
          `coercion: ${key} = ${JSON.stringify(value)} → ${lower === 'true'} (accepted: ${[...accepted].join('|')})`,
        );
        data[key] = lower === 'true';
      }
    }
  }
}

/**
 * Coerces non-string values to strings where the schema expects a string type.
 * This handles cases where LLMs return numbers or booleans instead of string values
 * for tool parameters like `old_string`, `content`, etc.
 * Common with self-hosted LLMs (e.g., via LMStudio, sglang, vllm).
 *
 * Only coerces scalar types (number, boolean, bigint) — objects and arrays are
 * left alone to avoid coercing `{ x: 1 }` to `"[object Object]"`.
 *
 * Avoids unnecessary coercion: if the value's current type is already accepted
 * by the schema (e.g., an integer in `anyOf: [integer, string]`), the value is
 * left unchanged.
 *
 * Handles nested objects, arrays of objects (via items.properties), and arrays
 * of primitives (via items.type).
 *
 * 日本語
 * スキーマが文字列型を期待する箇所で、文字列以外の値を文字列に矯正する。
 * `old_string` や `content` などのツール引数に、LLM が文字列ではなく数値や真偽値を返すケースに対処する。
 * セルフホストの LLM（例: LMStudio、sglang、vllm 経由）でよくある。
 *
 * スカラー型（number、boolean、bigint）だけを矯正する —— オブジェクトや配列は、`{ x: 1 }` を
 * `"[object Object]"` に矯正してしまわないよう手を付けない。
 *
 * 不要な矯正を避ける: 値の現在の型がすでにスキーマで受け入れられる場合（例: `anyOf: [integer, string]`
 * 中の整数）は、値を変更しない。
 *
 * 入れ子のオブジェクト、オブジェクトの配列（items.properties 経由）、プリミティブの配列（items.type 経由）を扱う。
 * 【補足】配列の要素を矯正するときは、元の配列を直接書き換えず、コピー（`coerced ??= [...value]`）を
 * 作って data[key] に差し替える。`??=` は左辺が null/undefined のときだけ代入する演算子。
 */
function fixStringValues(
  data: Record<string, unknown>,
  schema: Record<string, unknown>,
  rootSchema?: Record<string, unknown>,
  depth = 0,
) {
  // Guard against stack overflow from deeply nested data.
  // 深く入れ子になったデータによるスタックオーバーフローを防ぐ。
  if (depth > 64) return;
  const root = rootSchema ?? schema;
  const properties = getEffectiveProperties(schema, root);
  if (!properties && !schema['additionalProperties']) return;

  for (const key of Object.keys(data)) {
    const value = data[key];
    const additionalProps = schema['additionalProperties'];
    const propSchema =
      properties?.[key] ??
      (typeof additionalProps === 'object' && additionalProps !== null
        ? (additionalProps as Record<string, unknown>)
        : undefined);
    if (!propSchema) continue;

    // Resolve $ref so we get the effective schema for recursion decisions.
    // 再帰するかどうかの判断に実効スキーマを使えるよう、$ref を解決する。
    const resolved = resolvePropSchema(
      propSchema as Record<string, unknown>,
      root,
    );
    if (!resolved) continue;

    // Recurse into nested values
    // 入れ子の値へ再帰する
    if (typeof value === 'object' && value !== null) {
      if (Array.isArray(value)) {
        if (Array.isArray(resolved['prefixItems'])) {
          // Tuple validation (prefixItems): per-element schema resolution
          // タプル検証（prefixItems）: 要素ごとにスキーマを解決する
          let coerced: unknown[] | undefined;
          for (let i = 0; i < value.length; i++) {
            const elSchema = resolveArrayElementSchema(resolved, root, i);
            if (!elSchema) continue;
            const item = value[i];

            if (
              typeof item === 'object' &&
              item !== null &&
              !Array.isArray(item)
            ) {
              if (schemaHasObjectShape(elSchema, root)) {
                fixStringValues(
                  item as Record<string, unknown>,
                  elSchema,
                  root,
                  depth + 1,
                );
              }
            } else if (
              item !== null &&
              item !== undefined &&
              (typeof item === 'number' ||
                typeof item === 'boolean' ||
                typeof item === 'bigint')
            ) {
              const elAccepted = getAcceptedTypes(elSchema, root);
              if (elAccepted?.has('string')) {
                const currentType = valueToSchemaType(item);
                if (currentType && !typeIsAccepted(currentType, elAccepted)) {
                  coerced ??= [...value];
                  debugLogger.debug(
                    `coercion: ${key}[${i}] = ${String(item)} → ${JSON.stringify(String(item))} (accepted: ${[...elAccepted].join('|')})`,
                  );
                  coerced[i] = String(item);
                }
              }
            }
          }
          if (coerced) data[key] = coerced;
        } else {
          // Uniform items schema
          // 全要素共通の items スキーマ
          const itemsSchema = resolved['items'] as
            | Record<string, unknown>
            | undefined;
          if (itemsSchema) {
            // Resolve $ref on items schema too
            // items スキーマの $ref も解決する
            const resolvedItems = resolvePropSchema(itemsSchema, root);
            if (resolvedItems) {
              if (schemaHasObjectShape(resolvedItems, root)) {
                // Array of objects with defined properties — recurse into each item
                // プロパティが定義されたオブジェクトの配列 —— 各要素へ再帰する
                for (const item of value) {
                  if (
                    typeof item === 'object' &&
                    item !== null &&
                    !Array.isArray(item)
                  ) {
                    fixStringValues(
                      item as Record<string, unknown>,
                      resolvedItems,
                      root,
                      depth + 1,
                    );
                  }
                }
              } else {
                // Array of primitives — coerce each element if items schema
                // accepts string and the element's current type is not accepted.
                // プリミティブの配列 —— items スキーマが string を受け入れ、要素の現在の型が
                // 受け入れられない場合に、各要素を矯正する。
                const itemsAccepted = getAcceptedTypes(resolvedItems, root);
                if (itemsAccepted?.has('string')) {
                  let coerced: unknown[] | undefined;
                  for (let i = 0; i < value.length; i++) {
                    const item = value[i];
                    if (
                      item !== null &&
                      item !== undefined &&
                      (typeof item === 'number' ||
                        typeof item === 'boolean' ||
                        typeof item === 'bigint')
                    ) {
                      const currentType = valueToSchemaType(item);
                      if (
                        currentType &&
                        !typeIsAccepted(currentType, itemsAccepted)
                      ) {
                        coerced ??= [...value];
                        debugLogger.debug(
                          `coercion: ${key}[${i}] = ${String(item)} → ${JSON.stringify(String(item))} (accepted: ${[...itemsAccepted].join('|')})`,
                        );
                        coerced[i] = String(item);
                      }
                    }
                  }
                  if (coerced) data[key] = coerced;
                }
              }
            }
          }
        }
      } else {
        // Recurse into nested objects when sub-schema has properties or
        // additionalProperties (including via composition keywords).
        // サブスキーマが properties または additionalProperties を持つ（合成キーワード経由も含む）
        // 場合に、入れ子のオブジェクトへ再帰する。
        if (schemaHasObjectShape(resolved, root)) {
          fixStringValues(
            value as Record<string, unknown>,
            resolved,
            root,
            depth + 1,
          );
        }
      }
      continue;
    }

    // Only coerce scalar types that are plausibly model formatting mistakes.
    // Objects and arrays would stringify to "[object Object]" or similar,
    // which is almost never the intent.
    // モデルの書式ミスとしてもっともらしいスカラー型だけを矯正する。
    // オブジェクトや配列は "[object Object]" などに文字列化されてしまい、それが意図であることはまず無い。
    if (
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      typeof value === 'bigint'
    ) {
      const accepted = getAcceptedTypes(resolved, root);
      if (accepted?.has('string')) {
        // Don't coerce if the value's current type is already accepted
        // (e.g., integer 42 in anyOf: [integer, string]).
        // 値の現在の型がすでに受け入れられる場合（例: anyOf: [integer, string] 中の整数 42）は矯正しない。
        const currentType = valueToSchemaType(value);
        if (currentType && !typeIsAccepted(currentType, accepted)) {
          debugLogger.debug(
            `coercion: ${key} = ${String(value)} → ${JSON.stringify(String(value))} (accepted: ${[...accepted].join('|')})`,
          );
          data[key] = String(value);
        }
      }
    }
  }
}
