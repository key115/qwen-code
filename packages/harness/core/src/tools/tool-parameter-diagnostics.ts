/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */


// 【補足】このファイルの役割: ツールのパラメータ検証が失敗したときに、テレメトリ向けの
// 「診断データ（diagnostic data）」を組み立てる。
// - 例えば LLM が `{"limit": "10"}`（数値のはずが文字列）を渡して JSON Schema 検証に失敗した場合、
//   「params.limit で type 制約違反、期待 number・実際 string」のような分類情報を記録する。
// - 重要な設計: 値そのもの（ファイル内容やユーザーデータ）は一切記録しない。型と「形の分類（bucket）」、
//   長さを制限・サニタイズした名前だけを残し、プライバシーとログ肥大化を防ぐ。
// - 主な呼び出し元: packages/harness/core/src/tools/tools.ts の build()（検証失敗時に
//   ToolParameterValidationError を投げる）と、tools/streaming-tool-executor.ts（エラーから診断データを取り出す）。
import type { ErrorObject } from 'ajv';

// 【補足】パラメータエラーの細分類。json_schema=スキーマ違反、custom_semantic=ツール独自の意味検証、
// tool_state=ツールの状態起因、missing_reference=参照先が無い、file_precondition=ファイルの前提条件違反、
// unknown_*=分類できなかった（build 時 / 実行時）。
export type ToolParameterErrorSubtype =
  | 'json_schema'
  | 'custom_semantic'
  | 'tool_state'
  | 'missing_reference'
  | 'file_precondition'
  | 'unknown_build_validation'
  | 'unknown_execution_validation';

// 【補足】診断の詳細（JSON 文字列化されてテレメトリに載る）。schema_version は将来の形式変更に備えた版番号。
// quality は 'precise'（スキーマエラーから正確に分類できた）か 'fallback'（推定・不明）か。
export interface ToolParameterDiagnosticDetails {
  schema_version: 1;
  validation_source: 'json_schema' | 'custom' | 'build' | 'tool_execution';
  parameter_path?: string;
  validation_keyword?: string;
  expected_type?: string;
  actual_type?: string;
  expected_format?: string;
  actual_shape_bucket?: string;
  constraint_category?: string;
  quality: 'precise' | 'fallback';
  validation_phase: 'build' | 'execution';
}

// 【補足】テレメトリのイベント属性としてそのまま載せるための形。details はネストせず JSON 文字列にしている
// （属性値はフラットな文字列であることが多いため【推測】）。
export interface ToolParameterDiagnosticData extends Record<string, unknown> {
  tool_error_stage: 'parameter_validation';
  tool_error_subtype: ToolParameterErrorSubtype;
  tool_error_details_json: string;
}

// 【補足】値の「形」の要約。type は大まかな型、bucket は空/非空や JSON 文字列かどうか等の分類。
interface ValueShape {
  type: string;
  bucket: string;
}

// 【補足】診断データ付きのパラメータ検証エラー。tools.ts の build() が投げ、上位でキャッチされて
// getToolParameterDiagnosticData() で data が取り出される。
// `readonly data` のようにコンストラクタ引数に修飾子を付けると、同名のフィールドが自動で宣言・代入される
// （TS の parameter properties。Java ならフィールド宣言と this.data = data を手で書くところ）。
export class ToolParameterValidationError extends Error {
  constructor(
    message: string,
    readonly data: ToolParameterDiagnosticData,
  ) {
    super(message);
    this.name = 'ToolParameterValidationError';
  }
}

// 【補足】細分類と詳細から診断データを作る共通関数。Omit<T, K> は T から K を除いた型で、
// schema_version は呼び出し側に指定させず、ここで常に 1 を入れる。
export function createToolParameterDiagnosticData(
  subtype: ToolParameterErrorSubtype,
  details: Omit<ToolParameterDiagnosticDetails, 'schema_version'>,
): ToolParameterDiagnosticData {
  const boundedDetails: ToolParameterDiagnosticDetails = {
    schema_version: 1,
    ...details,
  };
  return {
    tool_error_stage: 'parameter_validation',
    tool_error_subtype: subtype,
    tool_error_details_json: JSON.stringify(boundedDetails),
  };
}

// 【補足】任意のエラー（unknown）から診断データを安全に取り出す。error.data が正しい形
// （tool_error_stage === 'parameter_validation' かつ subtype/details が文字列）のときだけ返し、
// それ以外は undefined。ToolParameterValidationError 以外のエラーでも同じ形の data を持っていれば拾える。
export function getToolParameterDiagnosticData(
  error: unknown,
): ToolParameterDiagnosticData | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const data = (error as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return undefined;
  const record = data as Record<string, unknown>;
  const subtype = record['tool_error_subtype'];
  const detailsJson = record['tool_error_details_json'];
  return record['tool_error_stage'] === 'parameter_validation' &&
    typeof subtype === 'string' &&
    typeof detailsJson === 'string'
    ? (record as ToolParameterDiagnosticData)
    : undefined;
}

// 【補足】build 時/実行時の検証失敗で、原因を分類できなかった場合のフォールバック診断データ。
export function createUnknownBuildDiagnosticData(): ToolParameterDiagnosticData {
  return createToolParameterDiagnosticData('unknown_build_validation', {
    validation_source: 'build',
    constraint_category: 'unknown',
    quality: 'fallback',
    validation_phase: 'build',
  });
}

export function createUnknownExecutionDiagnosticData(): ToolParameterDiagnosticData {
  return createToolParameterDiagnosticData('unknown_execution_validation', {
    validation_source: 'tool_execution',
    constraint_category: 'unknown',
    quality: 'fallback',
    validation_phase: 'execution',
  });
}

// 【補足】入力値の各位置（JSON Pointer 形式のパス。例: '', '/edits', '/edits/0/old_string'）ごとに値の形を記録する。
// tools.ts の build() で、スキーマ検証「前」に呼ばれる。検証が 'coerce' モードで値を型変換
// （例: "10" → 10）してしまう可能性があるため、LLM が実際に送った元の形を先に保存しておく。
// 巨大・深い入力で時間がかからないよう、最大 256 ノード・深さ 12 までに制限している。
export function captureParameterShapes(
  input: unknown,
): ReadonlyMap<string, ValueShape> {
  const shapes = new Map<string, ValueShape>();
  let visited = 0;

  const visit = (value: unknown, path: string, depth: number): void => {
    if (visited >= 256 || depth > 12) return;
    visited++;
    shapes.set(path, describeValueShape(value));
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, `${path}/${index}`, depth + 1));
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value)) {
        visit(entry, `${path}/${escapeJsonPointer(key)}`, depth + 1);
      }
    }
  };

  visit(input, '', 0);
  return shapes;
}

// 【補足】Ajv（JSON Schema バリデーター）の 1 件のエラーから、json_schema 種別の診断データを作る。
// - parameter_path: 'params.edits[].old_string' のように正規化したパス
// - expected_type / actual_type: 期待した型と、実際に送られた（元の）型
// - required エラーなら実際の型は 'missing'
// 条件付きスプレッド `...(cond ? {...} : {})` は「条件を満たすときだけプロパティを追加する」TS/JS の定番の書き方。
export function createSchemaDiagnosticData(
  error: ErrorObject,
  schema: unknown,
  originalShapes: ReadonlyMap<string, ValueShape>,
): ToolParameterDiagnosticData {
  const path = error.instancePath || '';
  const originalShape = originalShapes.get(path);
  const expectedType = getExpectedType(error, schema);
  const expectedFormat = getStringParam(error.params, 'format');

  return createToolParameterDiagnosticData('json_schema', {
    validation_source: 'json_schema',
    parameter_path: normalizeParameterPath(path, schema, error),
    validation_keyword: boundedCategory(error.keyword),
    ...(expectedType ? { expected_type: boundedCategory(expectedType) } : {}),
    ...(error.keyword === 'required'
      ? { actual_type: 'missing', actual_shape_bucket: 'missing' }
      : originalShape
      ? {
          actual_type: originalShape.type,
          actual_shape_bucket: originalShape.bucket,
        }
      : {}),
    ...(expectedFormat
      ? { expected_format: boundedCategory(expectedFormat) }
      : {}),
    constraint_category: constraintCategory(error.keyword),
    quality: 'precise',
    validation_phase: 'build',
  });
}

// 【補足】期待される型を求める。通常は Ajv エラーの params.type から取れるが、required（必須項目の欠落）
// エラーの場合はそこに型が無いので、スキーマを辿って欠落したプロパティの type を調べる。
function getExpectedType(
  error: ErrorObject,
  schema: unknown,
): string | undefined {
  const directType = getStringParam(error.params, 'type');
  if (directType || error.keyword !== 'required') return directType;

  const missingProperty = getStringParam(error.params, 'missingProperty');
  if (!missingProperty) return undefined;
  const parentSchema = schemaAtInstancePath(schema, error.instancePath);
  const properties = asRecord(parentSchema?.['properties']);
  const propertySchema = asRecord(properties?.[missingProperty]);
  const expected = propertySchema?.['type'];
  return typeof expected === 'string' ? expected : undefined;
}

// 【補足】インスタンスパス（値側のパス）に対応するスキーマ部分を辿る。数字のセグメントは配列要素とみなし
// items へ、それ以外は properties[セグメント] へ進む。
function schemaAtInstancePath(
  schema: unknown,
  instancePath: string,
): Record<string, unknown> | undefined {
  let current = asRecord(schema);
  for (const segment of instancePath.split('/').slice(1).map(unescapeJsonPointer)) {
    if (/^\d+$/u.test(segment)) {
      current = asRecord(current?.['items']);
      continue;
    }
    const properties = asRecord(current?.['properties']);
    current = asRecord(properties?.[segment]);
  }
  return current;
}

// 【補足】値の形を分類する（値そのものは記録しない）。
// 例: null → null, [] → array_empty, '' → string_empty, '{"a":1}' → string_json_object,
// {} → object_empty, NaN → number_nonfinite, undefined → missing。
// 文字列が JSON に見える場合（4096 文字以下）だけパースを試み、「JSON を文字列のまま渡してしまった」
// という LLM のよくある誤りを検出できるようにしている。
function describeValueShape(value: unknown): ValueShape {
  if (value === null) return { type: 'null', bucket: 'null' };
  if (Array.isArray(value)) {
    return {
      type: 'array',
      bucket: value.length === 0 ? 'array_empty' : 'array_nonempty',
    };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return { type: 'string', bucket: 'string_empty' };
    if (trimmed.length <= 4096 && (trimmed[0] === '[' || trimmed[0] === '{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return { type: 'string', bucket: 'string_json_array' };
        }
        if (parsed && typeof parsed === 'object') {
          return { type: 'string', bucket: 'string_json_object' };
        }
      } catch {
        // Shape classification is best-effort and never records the value.
        // （日本語）形の分類はベストエフォート（できる範囲で行う）であり、値そのものは決して記録しない。
      }
    }
    return { type: 'string', bucket: 'string_nonempty' };
  }
  if (typeof value === 'object') {
    return {
      type: 'object',
      bucket:
        Object.keys(value as Record<string, unknown>).length === 0
          ? 'object_empty'
          : 'object_nonempty',
    };
  }
  if (typeof value === 'number') {
    return {
      type: 'number',
      bucket: Number.isFinite(value) ? 'number_finite' : 'number_nonfinite',
    };
  }
  if (typeof value === 'boolean') return { type: 'boolean', bucket: 'boolean' };
  if (typeof value === 'undefined') return { type: 'missing', bucket: 'missing' };
  return { type: 'other', bucket: 'other' };
}

// 【補足】JSON Pointer 形式のパスを、プライバシーに配慮した表示用パスに正規化する。
// - 配列の添字は '[]' に置き換える（何番目かは記録しない）
// - スキーマに定義されたプロパティ名だけをそのまま残し、未定義のキー（ユーザーデータかもしれない）は '{}' にする
// - 最大 12 セグメントまで
// 例: '/edits/3/old_string' → 'params.edits[].old_string'
function normalizeParameterPath(
  instancePath: string,
  schema: unknown,
  error: ErrorObject,
): string {
  const rawSegments = instancePath
    .split('/')
    .slice(1)
    .map(unescapeJsonPointer);
  const outputSegments: string[] = [];
  let currentSchema = asRecord(schema);

  for (const segment of rawSegments.slice(0, 12)) {
    if (/^\d+$/u.test(segment)) {
      outputSegments.push('[]');
      currentSchema = asRecord(currentSchema?.['items']);
      continue;
    }
    const properties = asRecord(currentSchema?.['properties']);
    if (properties && Object.hasOwn(properties, segment)) {
      outputSegments.push(boundedPathSegment(segment));
      currentSchema = asRecord(properties[segment]);
    } else {
      outputSegments.push('{}');
      currentSchema = asRecord(currentSchema?.['additionalProperties']);
    }
  }

  if (error.keyword === 'required') {
    const missingProperty = getStringParam(error.params, 'missingProperty');
    const properties = asRecord(currentSchema?.['properties']);
    if (missingProperty && properties && Object.hasOwn(properties, missingProperty)) {
      outputSegments.push(boundedPathSegment(missingProperty));
    }
  }

  return `params${outputSegments
    .map((segment) => (segment === '[]' ? segment : `.${segment}`))
    .join('')}`;
}

// 【補足】Ajv のキーワードを、大まかな制約カテゴリ（型・存在・形式・個数/長さ・形・許可値など）に分類する。
function constraintCategory(keyword: string): string {
  if (keyword === 'type') return 'type';
  if (keyword === 'required') return 'presence';
  if (keyword === 'format' || keyword === 'pattern') return 'format';
  if (
    keyword === 'minItems' ||
    keyword === 'maxItems' ||
    keyword === 'minLength' ||
    keyword === 'maxLength' ||
    keyword === 'minProperties' ||
    keyword === 'maxProperties'
  ) {
    return 'cardinality';
  }
  if (keyword === 'additionalProperties') return 'shape';
  if (keyword === 'enum' || keyword === 'const') return 'allowed_category';
  return 'schema_constraint';
}

// 【補足】値がプレーンなオブジェクト（配列・null 以外）なら Record として返し、それ以外は undefined。
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function getStringParam(
  params: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = params[key];
  return typeof value === 'string' && value ? value : undefined;
}

// 【補足】記録する文字列を安全な文字だけにし、64 文字に切り詰める（テレメトリの肥大化・不正文字を防ぐ）。
function boundedCategory(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/gu, '_').slice(0, 64);
}

function boundedPathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 64);
}

// 【補足】JSON Pointer（RFC 6901）のエスケープ。'~' → '~0'、'/' → '~1'。下の関数はその逆変換。
function escapeJsonPointer(value: string): string {
  return value.replace(/~/gu, '~0').replace(/\//gu, '~1');
}

function unescapeJsonPointer(value: string): string {
  return value.replace(/~1/gu, '/').replace(/~0/gu, '~');
}
