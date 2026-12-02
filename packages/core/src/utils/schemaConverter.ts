/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Utility for converting JSON Schemas to be compatible with different LLM providers.
 * Specifically focuses on downgrading modern JSON Schema (Draft 7/2020-12) to
 * OpenAPI 3.0 compatible Schema Objects, which is required for Google Gemini API.
 *
 * 日本語
 * JSON Schema を各 LLM プロバイダーに適合する形へ変換するユーティリティ。
 * 特に、新しい JSON Schema（Draft 7 / 2020-12）を OpenAPI 3.0 互換の Schema Object へ
 * ダウングレードすることに重点を置く（Google Gemini API ではこれが必要）。
 */

// 【補足】このファイルの役割: ツール（関数呼び出し / Tool Calling）の引数スキーマを、
// LLM プロバイダーへ送信する直前にプロバイダー向けへ整形する純粋関数群。
// - convertSchema(): schemaCompliance 設定が 'openapi_30' のとき OpenAPI 3.0 形式へ変換する。
//   呼び出し元: packages/core/src/core/openaiContentGenerator/converter.ts と
//   packages/core/src/core/anthropicContentGenerator/converter.ts（ツール宣言の変換時）。
// - relaxSchemaForFunctionCalling(): OpenAI 互換ゲートウェイ向けに一部制約を「送信時だけ」緩める。
//   呼び出し元: openaiContentGenerator/converter.ts（convertSchema の直後に適用）。
// どちらも送信用（wire）スキーマを変えるだけで、ツール実行前のローカル検証は
// 元のスキーマで行われる（schemaValidator.ts / validateToolParams）。

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実行時は単なる文字列。
export type SchemaComplianceMode = 'auto' | 'openapi_30';

/**
 * Converts a JSON Schema to be compatible with the specified compliance mode.
 * （指定された準拠モードに合うよう JSON Schema を変換する。）
 */
export function convertSchema(
  schema: Record<string, unknown>,
  mode: SchemaComplianceMode = 'auto',
): Record<string, unknown> {
  if (mode === 'openapi_30') {
    return toOpenAPI30(schema);
  }

  // Default ('auto') mode now does nothing.
  // 既定（'auto'）モードでは現在は何もしない（入力をそのまま返す）。
  return schema;
}

/**
 * Converts Modern JSON Schema to OpenAPI 3.0 Schema Object.
 * Attempts to preserve semantics where possible through transformations.
 *
 * 日本語
 * 新しい JSON Schema を OpenAPI 3.0 の Schema Object に変換する。
 * 可能な範囲で、変換によって意味（受理する値の集合）を保つよう努める。
 * 【補足】内部の convert() はスキーマツリーを再帰的にたどり、各ノードの新しいオブジェクトを作る
 * （入力は変更しない）。プリミティブ値はそのまま、配列は要素ごとに変換する。
 */
function toOpenAPI30(schema: Record<string, unknown>): Record<string, unknown> {
  const convert = (obj: unknown): unknown => {
    if (typeof obj !== 'object' || obj === null) {
      return obj;
    }

    if (Array.isArray(obj)) {
      return obj.map(convert);
    }

    const source = obj as Record<string, unknown>;
    const target: Record<string, unknown> = {};

    // 1. Type Handling
    // 1. 型（type）の処理
    // 【補足】例: { type: ['string', 'null'] } → { type: 'string', nullable: true }
    if (Array.isArray(source['type'])) {
      const types = source['type'] as string[];
      // Handle ["string", "null"] pattern common in modern schemas
      // 新しいスキーマでよく使われる ["string", "null"] パターンを処理する
      if (types.length === 2 && types.includes('null')) {
        target['type'] = types.find((t) => t !== 'null');
        target['nullable'] = true;
      } else {
        // Fallback for other unions: take the first non-null type
        // OpenAPI 3.0 doesn't support type arrays.
        // Ideal fix would be anyOf, but simple fallback is safer for now.
        //
        // 日本語
        // その他のユニオンへのフォールバック: null 以外の最初の型を採用する。
        // OpenAPI 3.0 は type の配列をサポートしない。
        // 理想的には anyOf に変換すべきだが、現時点では単純なフォールバックの方が安全。
        target['type'] = types.find((t) => t !== 'null') ?? types[0];
        if (types.includes('null')) {
          target['nullable'] = true;
        }
      }
    } else if (source['type'] !== undefined) {
      target['type'] = source['type'];
    }

    // 2. Const Handling (Draft 6+) -> Enum (OpenAPI 3.0)
    // Stringified for the same reason step 5 stringifies `enum`: this
    // produces an enum, and Gemini requires those to be strings. Step 5
    // cannot cover it, since it keys off `source['enum']`, which a
    // const-only schema never sets.
    //
    // 日本語
    // 2. const の処理（Draft 6 以降）→ enum（OpenAPI 3.0）
    // 手順 5 が `enum` を文字列化するのと同じ理由で文字列化する: ここでは enum を生成し、
    // Gemini は enum の値が文字列であることを要求するため。手順 5 は `source['enum']` を
    // 見て処理するので、const だけのスキーマ（enum を持たない）はそこでは拾えない。
    // 【補足】例: { const: 1 } → { enum: ['1'] }
    if (source['const'] !== undefined) {
      target['enum'] = [String(source['const'])];
      delete target['const'];
    }

    // 3. Exclusive Limits (Draft 6+ number) -> (Draft 4 boolean)
    // exclusiveMinimum: 10 -> minimum: 10, exclusiveMinimum: true
    //
    // 日本語
    // 3. 排他的な上下限（Draft 6 以降は数値）→（Draft 4 は真偽値）
    // exclusiveMinimum: 10 → minimum: 10, exclusiveMinimum: true
    if (typeof source['exclusiveMinimum'] === 'number') {
      target['minimum'] = source['exclusiveMinimum'];
      target['exclusiveMinimum'] = true;
    }
    if (typeof source['exclusiveMaximum'] === 'number') {
      target['maximum'] = source['exclusiveMaximum'];
      target['exclusiveMaximum'] = true;
    }

    // 4. Array Items (Tuple -> Single Schema)
    // OpenAPI 3.0 items must be a schema object, not an array of schemas
    // 4. 配列の items（タプル → 単一スキーマ）: OpenAPI 3.0 の items はスキーマ配列ではなく単一オブジェクト
    if (Array.isArray(source['items'])) {
      // Tuple support is tricky.
      // Best effort: Use the first item's schema as a generic array type
      // or convert to an empty object (any type) if mixed.
      // For now, we'll strip it to allow validation to pass (accepts any items)
      // This matches the legacy behavior but is explicit.
      // Ideally, we could use `oneOf` on the items if we wanted to be stricter.
      //
      // 日本語
      // タプル対応は難しい。
      // 最善策としては、最初の要素のスキーマを汎用の配列型として使うか、
      // 型が混在するなら空オブジェクト（任意の型）に変換すること。
      // 現時点では、検証が通るよう items を取り除く（任意の要素を受け入れる）。
      // これは従来の挙動と同じだが、明示的に行っている。
      // より厳密にしたいなら、items に `oneOf` を使う方法も考えられる。
      // 【補足】target はまだ items を持たないので delete は実質的に何もしない（意図の明示）。
      // 下の手順 6 のループでも 'items' はスキップされるため、結果に items は出力されない。
      delete target['items'];
    } else if (
      typeof source['items'] === 'object' &&
      source['items'] !== null
    ) {
      target['items'] = convert(source['items']);
    }

    // 5. Enum Stringification
    // Gemini strictly requires enums to be strings
    // 5. enum の文字列化: Gemini は enum の値が文字列であることを厳格に要求する
    if (Array.isArray(source['enum'])) {
      target['enum'] = source['enum'].map(String);
    }

    // 6. Recursively process other properties
    // 6. その他のプロパティを再帰的に処理する
    for (const [key, value] of Object.entries(source)) {
      // `properties` / `$defs` / `definitions` are name->schema MAPS: their
      // keys are property/definition names, not JSON Schema keywords. Walking
      // one as if it were a schema node makes every step above misfire on a
      // property whose name collides with a keyword — a property called
      // `const` is replaced by a bogus `enum`, one called `default` is
      // dropped by the skip list below, and one called `type` is copied
      // verbatim instead of being converted. Only the VALUES are schemas.
      //
      // 日本語
      // `properties` / `$defs` / `definitions` は「名前 → スキーマ」のマップであり、
      // そのキーはプロパティ名・定義名であって JSON Schema のキーワードではない。
      // これをスキーマノードとしてたどると、キーワードと同名のプロパティで上の各手順が誤作動する —
      // `const` という名前のプロパティは偽の `enum` に置き換えられ、`default` という名前のものは
      // 下のスキップリストで落とされ、`type` という名前のものは変換されずそのままコピーされる。
      // スキーマなのは値（VALUE）だけである。
      if (
        (key === 'properties' || key === '$defs' || key === 'definitions') &&
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value)
      ) {
        const map: Record<string, unknown> = {};
        for (const [mapKey, mapValue] of Object.entries(
          value as Record<string, unknown>,
        )) {
          map[mapKey] = convert(mapValue);
        }
        target[key] = map;
        continue;
      }

      // Skip fields we've already handled or want to remove
      // 処理済み、または削除したいフィールドはスキップする
      if (
        key === 'type' ||
        key === 'const' ||
        key === 'items' ||
        key === 'enum' ||
        key === '$schema' ||
        key === '$id' ||
        key === 'default' || // Optional: Gemini sometimes complains about defaults conflicting with types （任意: Gemini は default が型と矛盾すると文句を言うことがある）
        key === 'dependencies' ||
        key === 'patternProperties'
      ) {
        continue;
      }

      // Step 3 consumes only the NUMERIC form of the exclusive limits, so
      // only the numeric form may be skipped here. A boolean is a Draft 4
      // schema that already carries the exact shape step 3 emits, and
      // skipping it unconditionally dropped it: `{minimum: 10,
      // exclusiveMinimum: true}` came back as `{minimum: 10}`, silently
      // relaxing `> 10` into `>= 10`. That also made this function
      // non-idempotent — feeding its own output back in lost the flag it had
      // just added.
      //
      // 日本語
      // 手順 3 が処理するのは排他的上下限の「数値」形式だけなので、ここでスキップしてよいのも数値形式だけ。
      // 真偽値なら Draft 4 のスキーマで、すでに手順 3 が出力するのと同じ形をしている。
      // 以前は無条件にスキップしていたため値が失われていた: `{minimum: 10, exclusiveMinimum: true}` が
      // `{minimum: 10}` として返り、`> 10` が黙って `>= 10` に緩められていた。
      // さらにこの関数が冪等（idempotent）でなくなっていた — 自分の出力を再入力すると、
      // 直前に付けたフラグが失われた。
      if (
        (key === 'exclusiveMinimum' || key === 'exclusiveMaximum') &&
        typeof value === 'number'
      ) {
        continue;
      }

      target[key] = convert(value);
    }

    // Preserve default if it doesn't conflict (simple pass-through)
    // if (source['default'] !== undefined) {
    //   target['default'] = source['default'];
    // }
    //
    // 日本語
    // 矛盾しなければ default を保持する（単純な素通し）— 上記は無効化されたコード例。
    // 【補足】現状 default は常に削除される（上のスキップリスト参照）。

    return target;
  };

  return convert(schema) as Record<string, unknown>;
}

/**
 * Relaxes a tool-parameter JSON Schema for the OpenAI-compatible wire
 * format (#7315).
 *
 * OpenAI's structured-output contract requires that when an object schema
 * carries `additionalProperties: false`, every property must be listed in
 * `required`; several OpenAI-compatible gateways enforce this server-side
 * by silently promoting ALL properties to required. For tools with
 * genuinely optional fields the model is then forced to emit every field
 * on every call — the Agent tool's mutually exclusive `working_dir` and
 * `isolation` become impossible to satisfy, and the model loops on the
 * client-side validation error until loop detection kills the run.
 *
 * The relaxation is deliberately surgical:
 * - `additionalProperties: false` is removed on object levels that declare
 *   optional properties (some `properties` key missing from `required`) or
 *   no declared properties. Levels where every property is required keep the
 *   constraint — there is nothing for a gateway to promote.
 * - `$schema` / `$id` metadata is dropped at every schema level (some
 *   gateways reject unknown keywords).
 * - `uniqueItems` is dropped at every schema level because some
 *   OpenAI-compatible function-calling endpoints reject it.
 * - When the source schema can be validated locally, empty object declarations
 *   and string / array length limits at or above 1999 are dropped because
 *   grammar-based endpoints can turn them into invalid or rejected rules.
 * - With `openUndeclaredObjects`, an object level that declares properties
 *   but omits `additionalProperties` gets an explicit
 *   `additionalProperties: true`. JSON Schema already treats the omission
 *   as open, but some constrained decoders (DashScope qwen4-max) read it as
 *   closed: the model then drops the keys the task needs, or repeats the
 *   declared ones until the token limit. The insertion skips schemas that
 *   use `unevaluatedProperties` and levels with an explicit value.
 * - Other constraints pass through untouched; client-side
 *   `validateToolParams` still enforces the full source schema, so the
 *   constraint is relaxed on the wire only.
 *
 * Pure: returns new objects, never mutates the input.
 *
 * 日本語
 * ツール引数の JSON Schema を、OpenAI 互換の送信形式（wire format）向けに緩める（#7315）。
 *
 * OpenAI の構造化出力（structured output）の契約では、オブジェクトスキーマが
 * `additionalProperties: false` を持つ場合、全プロパティを `required` に列挙しなければならない。
 * いくつかの OpenAI 互換ゲートウェイはこれをサーバー側で強制し、黙って「全」プロパティを必須に
 * 格上げしてしまう。本当に任意のフィールドを持つツールでは、モデルが毎回すべてのフィールドを
 * 出力させられる — Agent ツールの互いに排他的な `working_dir` と `isolation` は満たせなくなり、
 * モデルはクライアント側の検証エラーをループし続け、最終的にループ検出が実行を止める。
 *
 * 緩和は意図的に最小限（外科的）にしている:
 * - `additionalProperties: false` は、任意プロパティを宣言している階層（`properties` の
 *   いずれかのキーが `required` に無い）、または宣言プロパティが無い階層でのみ削除する。
 *   全プロパティが必須の階層は制約を保つ — ゲートウェイが格上げするものが無いため。
 * - `$schema` / `$id` のメタデータは全階層で削除する（未知のキーワードを拒否するゲートウェイがある）。
 * - `uniqueItems` は全階層で削除する。一部の OpenAI 互換の関数呼び出しエンドポイントが拒否するため。
 * - 元スキーマをローカルで検証できる場合は、空のオブジェクト宣言と、1999 以上の文字列長 / 配列長の
 *   制限を削除する。文法（grammar）ベースのエンドポイントがこれらを無効なルールや拒否される
 *   ルールに変換してしまうことがあるため。
 * - `openUndeclaredObjects` 指定時は、プロパティを宣言しつつ `additionalProperties` を省略している
 *   オブジェクト階層に明示的な `additionalProperties: true` を付ける。JSON Schema では省略は
 *   「開いている（追加キー可）」扱いだが、一部の制約付きデコーダー（DashScope qwen4-max）は
 *   「閉じている」と解釈する: するとモデルはタスクに必要なキーを落としたり、宣言済みのキーを
 *   トークン上限まで繰り返したりする。`unevaluatedProperties` を使うスキーマと、値が明示されている
 *   階層には挿入しない。
 * - その他の制約はそのまま通す。クライアント側の `validateToolParams` は引き続き元のスキーマ全体で
 *   検証するので、制約が緩むのは送信時だけである。
 *
 * 純粋関数: 新しいオブジェクトを返し、入力を変更しない。
 *
 * 【補足】引数:
 * - relaxGrammarConstraints: 呼び出し元（openaiContentGenerator/converter.ts）が
 *   canValidateLocally（ローカル検証可能か）を渡す。true のときだけ文法向けの緩和を行う。
 * - openUndeclaredObjects: プロバイダー設定に応じて追加キー許可を明示するかどうか。
 */
export function relaxSchemaForFunctionCalling(
  schema: Record<string, unknown>,
  relaxGrammarConstraints = false,
  openUndeclaredObjects = false,
): Record<string, unknown> {
  // 【補足】additionalProperties: true を後付けする候補（変換後ノード）の一覧。
  // 全体を走査し終えるまで確定できないため（途中で unevaluatedProperties が見つかれば
  // 全体を取りやめる）、まず集めておき最後にまとめて付与する。undefined は「付与しない」の意味。
  let openObjectCandidates: Array<Record<string, unknown>> | undefined =
    openUndeclaredObjects ? [] : undefined;
  const relax = (obj: unknown): unknown => {
    if (typeof obj !== 'object' || obj === null) {
      return obj;
    }
    if (Array.isArray(obj)) {
      return obj.map(relax);
    }
    const source = obj as Record<string, unknown>;
    const target: Record<string, unknown> = {};

    // An explicit additionalProperties annotates keys that unevaluatedProperties
    // can observe through applicators and references elsewhere in the schema.
    //
    // 日本語
    // 明示的な additionalProperties は、スキーマの別の場所にある適用子（allOf 等）や参照（$ref）を
    // 通じて unevaluatedProperties が観測できるキーに注釈を付けてしまう（=評価結果が変わる）。
    // 【補足】そのため unevaluatedProperties がどこかに 1 つでもあれば、追加キー許可の挿入を全面的にやめる。
    if ('unevaluatedProperties' in source) {
      openObjectCandidates = undefined;
    }
    // 【補足】この階層の状態を事前に計算する:
    // - hasOptionalProperties: required に無いプロパティがあるか
    // - hasEmptyProperties: properties: {} が明示されているか
    // - canBeObject: type 未指定・'object'・'object' を含む配列のいずれか
    // - hasNoDeclaredProperties: プロパティ宣言が実質無いオブジェクトか
    const properties = source['properties'];
    const propertyKeys =
      typeof properties === 'object' &&
      properties !== null &&
      !Array.isArray(properties)
        ? Object.keys(properties)
        : undefined;
    const required = Array.isArray(source['required'])
      ? (source['required'] as unknown[]).filter(
          (r): r is string => typeof r === 'string',
        )
      : [];
    const hasOptionalProperties =
      propertyKeys?.some((key) => !required.includes(key)) ?? false;
    const hasEmptyProperties = propertyKeys?.length === 0;
    const type = source['type'];
    const canBeObject =
      type === undefined ||
      type === 'object' ||
      (Array.isArray(type) && type.includes('object'));
    const hasNoDeclaredProperties =
      hasEmptyProperties || (canBeObject && properties === undefined);

    for (const [key, value] of Object.entries(source)) {
      if (key === '$schema' || key === '$id' || key === 'uniqueItems') {
        continue;
      }
      if (
        relaxGrammarConstraints &&
        key === 'properties' &&
        hasEmptyProperties
      ) {
        continue;
      }
      if (
        relaxGrammarConstraints &&
        (key === 'minLength' ||
          key === 'maxLength' ||
          key === 'minItems' ||
          key === 'maxItems') &&
        typeof value === 'number' &&
        value >= 1999
      ) {
        continue;
      }
      if (
        key === 'additionalProperties' &&
        value === false &&
        (hasOptionalProperties ||
          (relaxGrammarConstraints && hasNoDeclaredProperties))
      ) {
        continue;
      }
      // These keywords contain JSON values, not nested schemas.
      // これらのキーワードはネストしたスキーマではなく JSON 値を持つ。
      // 【補足】中身を relax() で走査すると値の中の `$schema` 等のキーが誤って消えるため、
      // structuredClone（深いコピー）で丸ごと複製し、入力との参照共有も避ける。
      if (
        key === 'const' ||
        key === 'default' ||
        key === 'enum' ||
        key === 'example' ||
        key === 'examples'
      ) {
        target[key] = structuredClone(value);
        continue;
      }
      // These keywords are name->schema/value maps: their keys are names, not
      // JSON Schema keywords. A map entry literally named `$schema`,
      // `uniqueItems`, or `additionalProperties` must survive — only the
      // values are schemas to relax.
      //
      // 日本語
      // これらのキーワードは「名前 → スキーマ / 値」のマップで、キーは名前であって JSON Schema の
      // キーワードではない。`$schema`、`uniqueItems`、`additionalProperties` という名前の
      // マップエントリーも残さなければならない — 緩和対象のスキーマなのは値だけである。
      if (
        (key === 'properties' ||
          key === 'patternProperties' ||
          key === '$defs' ||
          key === 'definitions' ||
          key === 'dependencies' ||
          key === 'dependentSchemas' ||
          key === 'dependentRequired') &&
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value)
      ) {
        const map: Record<string, unknown> = {};
        for (const [mapKey, mapValue] of Object.entries(
          value as Record<string, unknown>,
        )) {
          map[mapKey] = relax(mapValue);
        }
        target[key] = map;
        continue;
      }
      target[key] = relax(value);
    }
    // 【補足】プロパティを 1 つ以上宣言し、additionalProperties を省略しているオブジェクト階層を
    // 後付けの候補として登録する（実際の付与は走査完了後）。
    if (
      openObjectCandidates &&
      canBeObject &&
      propertyKeys?.length &&
      !('additionalProperties' in source)
    ) {
      openObjectCandidates.push(target);
    }
    return target;
  };

  const relaxed = relax(schema) as Record<string, unknown>;
  for (const target of openObjectCandidates ?? []) {
    target['additionalProperties'] = true;
  }
  return relaxed;
}
