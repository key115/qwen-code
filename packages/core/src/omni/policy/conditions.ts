/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Restricted `when` condition DSL for fixed policies (policy design §8.3).
 *
 * Conditions are Mapbox-style expression arrays: `[operator, ...operands]`.
 * A comparison takes exactly two operands, each either a
 * `["field", "<namespace.name>"]` reference or a bare literal —
 * `[">", ["field", "resource.width"], 3000]`. Combinators nest recursively:
 * `["all", <expr>, ...]`, `["any", <expr>, ...]`, `["!", <expr>]`. No
 * arbitrary code, no JSONPath, no value-producing sub-expressions inside
 * operands. Evaluation is three-valued: a comparison over a field that
 * cannot be resolved yields `unavailable`, which must NEVER be silently
 * treated as false — the caller applies the policy's
 * `onConditionUnavailable` behavior (default: skip) and the run record
 * names the missing fields.
 *
 * 日本語
 * 固定ポリシー（fixed policy）用に制限された `when` 条件 DSL（ポリシー設計 §8.3）。
 *
 * 条件は Mapbox 形式の式配列 `[演算子, ...オペランド]` で表す。比較はちょうど 2 つのオペランドを取り、
 * それぞれは `["field", "<namespace.name>"]` の参照か素のリテラル —
 * 例: `[">", ["field", "resource.width"], 3000]`。結合子は再帰的に入れ子にできる:
 * `["all", <expr>, ...]`、`["any", <expr>, ...]`、`["!", <expr>]`。任意コード、JSONPath、
 * オペランド内で値を生成する部分式は許さない。評価は三値（three-valued）: 解決できないフィールドに
 * 対する比較は `unavailable` となり、これを黙って false として扱っては「絶対に」ならない —
 * 呼び出し側がポリシーの `onConditionUnavailable` の振る舞い（既定: skip）を適用し、
 * 実行記録（run record）に欠けたフィールド名が残る。
 *
 * 【補足】このファイルの役割: Omni のメディア処理ポリシー（例: 大きすぎる画像は縮小する等）の
 * 発火条件を評価・検証する純粋関数群。
 * - validateFixedPolicyCondition: 設定の正規化時に構造検証（./config.ts から呼ばれる）
 * - evaluateFixedPolicyCondition / conditionUsesNamespace: 実行時の評価（./orchestrator.ts から呼ばれる）
 * 例外を投げない「全域関数（total function）」として作られ、不正入力は unavailable に縮退する。
 */

/** Readable fields, grouped in their three natural namespaces. */
/** 日本語: 読み取り可能なフィールド。自然な 3 つの名前空間ごとにまとめている（＋ memory 名前空間）。
 * 【補足】`as const` を付けると配列が readonly のリテラル型タプルになり、下の
 * `(typeof X)[number]` で要素の文字列リテラルのユニオン型を取り出せる（Java の enum の代わり）。 */
export const RESOURCE_CONDITION_FIELDS = [
  'sizeBytes',
  'durationMs',
  'width',
  'height',
  'maxWidth',
  'maxHeight',
  'frameRate',
  'frameCount',
  'bitRate',
  'sampleRateHz',
  'channels',
  'estimatedTokenCount',
] as const;
export const REQUEST_CONDITION_FIELDS = ['totalEstimatedMediaTokens'] as const;
export const SESSION_CONDITION_FIELDS = [
  'contextWindowTokens',
  'promptTokenCount',
  'reservedOutputTokens',
  'availableContextTokens',
] as const;
/** Memory-state fields (policy design §4.1/4.4): 1 when the media
 * memory subgraph of the item being matched already carries an output
 * with the corresponding role, 0 when it does not. Numeric so the
 * comparison operators work unchanged — `["==", ["field",
 * "memory.hasTranscript"], 0]` reads as "no transcript yet". */
/** 日本語: メモリー状態のフィールド（ポリシー設計 §4.1/4.4）: 照合中の項目のメディアメモリー
 * サブグラフが、対応する役割（文字起こし・OCR・キャプション等）の出力をすでに持っていれば 1、
 * 持っていなければ 0。数値にしているので比較演算子がそのまま使える —
 * `["==", ["field", "memory.hasTranscript"], 0]` は「まだ文字起こしが無い」と読める。 */
export const MEMORY_CONDITION_FIELDS = [
  'hasTranscript',
  'hasOcr',
  'hasCaption',
  'hasSummary',
  'hasKeyframes',
  'hasClip',
] as const;

export type ResourceConditionField = (typeof RESOURCE_CONDITION_FIELDS)[number];
export type RequestConditionField = (typeof REQUEST_CONDITION_FIELDS)[number];
export type SessionConditionField = (typeof SESSION_CONDITION_FIELDS)[number];
export type MemoryConditionField = (typeof MEMORY_CONDITION_FIELDS)[number];

/** Fully-qualified field name, e.g. `resource.sizeBytes`. */
/** 日本語: 完全修飾のフィールド名。例: `resource.sizeBytes`。
 * 【補足】テンプレートリテラル型（`resource.${...}`）で「名前空間.フィールド名」の全組み合わせを
 * 型レベルで列挙している。 */
export type FixedPolicyField =
  | `resource.${ResourceConditionField}`
  | `request.${RequestConditionField}`
  | `session.${SessionConditionField}`
  | `memory.${MemoryConditionField}`;

/** Operand of a comparison: a field reference or a bare literal. */
/** 日本語: 比較のオペランド。フィールド参照か素のリテラル。 */
export type ConditionOperand =
  | ['field', FixedPolicyField]
  | number
  | string
  | boolean;

export type ComparisonOperator = '>' | '>=' | '<' | '<=' | '==' | '!=';

export type ComparisonCondition = [
  ComparisonOperator,
  ConditionOperand,
  ConditionOperand,
];

// 【補足】条件式の型。比較、または all/any（可変長タプル `...FixedPolicyCondition[]`）、
// または ! による否定の再帰的なユニオン型。
export type FixedPolicyCondition =
  | ComparisonCondition
  | ['all' | 'any', ...FixedPolicyCondition[]]
  | ['!', FixedPolicyCondition];

/** Values feeding field resolution. Resource/request/session entries are
 * numeric; an absent entry means the field could not be obtained for this
 * resource (e.g. `durationMs` for an image, or a probe that returned
 * nothing). The memory namespace is numeric too (0/1 presence flags); it
 * is ABSENT ENTIRELY when memory state could not be consulted (memory
 * disabled, no binding, store unreadable) — a memory condition then
 * evaluates `unavailable`, never silently false. */
/** 日本語: フィールド解決に使う値。resource/request/session の各エントリは数値で、エントリが無い
 * ことは、そのリソースについてフィールドが取得できなかったことを意味する（例: 画像の `durationMs`、
 * または何も返さなかったプローブ）。memory 名前空間も数値（0/1 の有無フラグ）だが、
 * メモリー状態を参照できなかったとき（メモリー無効、バインディング無し、ストア読み取り不可）は
 * 名前空間「ごと」存在しない — その場合 memory 条件は `unavailable` と評価され、
 * 黙って false にはならない。
 * 【補足】Partial<Record<K, V>> は「K の各キーを省略可能なプロパティとして持つオブジェクト型」。 */
export interface FixedPolicyConditionContext {
  resource?: Partial<Record<ResourceConditionField, number>>;
  request?: Partial<Record<RequestConditionField, number>>;
  session?: Partial<Record<SessionConditionField, number>>;
  memory?: Partial<Record<MemoryConditionField, number>>;
}

// 【補足】評価結果の判別可能ユニオン（discriminated union）。outcome の値で分岐すると
// TypeScript が型を絞り込み、unavailable のときだけ missingFields にアクセスできる。
export type ConditionEvaluation =
  | { outcome: 'match' }
  | { outcome: 'no_match' }
  | {
      outcome: 'unavailable';
      /** Field names (or operand descriptions) that made the result
       * undecidable — surfaced in the policy run record. */
      /** 日本語: 結果を決定不能にしたフィールド名（またはオペランドの説明）— ポリシー実行記録に表示される。 */
      missingFields: string[];
    };

const MATCH: ConditionEvaluation = { outcome: 'match' };
const NO_MATCH: ConditionEvaluation = { outcome: 'no_match' };

// 【補足】欠けたフィールド名を Set で重複除去して unavailable 結果を作るヘルパー。
function unavailable(missingFields: string[]): ConditionEvaluation {
  return { outcome: 'unavailable', missingFields: [...new Set(missingFields)] };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const COMPARISON_OPERATORS: readonly ComparisonOperator[] = [
  '>',
  '>=',
  '<',
  '<=',
  '==',
  '!=',
];

function isComparisonOperator(v: unknown): v is ComparisonOperator {
  return (COMPARISON_OPERATORS as readonly unknown[]).includes(v);
}

const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  ...RESOURCE_CONDITION_FIELDS.map((f) => `resource.${f}`),
  ...REQUEST_CONDITION_FIELDS.map((f) => `request.${f}`),
  ...SESSION_CONDITION_FIELDS.map((f) => `session.${f}`),
  ...MEMORY_CONDITION_FIELDS.map((f) => `memory.${f}`),
]);

/**
 * Whether a `when` expression references any field of the given
 * namespace (`resource.` / `request.` / `session.` / `memory.`) — the
 * orchestrator uses this to skip computing an expensive namespace (the
 * memory subgraph query) when no policy in play reads it.
 *
 * 日本語
 * `when` 式が指定の名前空間（`resource.` / `request.` / `session.` / `memory.`）のフィールドを
 * 1 つでも参照しているか — オーケストレーターはこれを使い、使用中のどのポリシーも読まない場合に
 * 高コストな名前空間（メモリーサブグラフの問い合わせ）の計算を省く。
 * 【補足】orchestrator.ts で `conditionUsesNamespace(policy.when, 'memory')` として呼ばれる。
 */
export function conditionUsesNamespace(
  condition: FixedPolicyCondition,
  namespace: string,
): boolean {
  const node: unknown = condition;
  if (!Array.isArray(node)) return false;
  const prefix = `${namespace}.`;
  for (const operand of node) {
    if (!Array.isArray(operand)) continue;
    if (
      operand.length === 2 &&
      operand[0] === 'field' &&
      typeof operand[1] === 'string'
    ) {
      if (operand[1].startsWith(prefix)) return true;
      continue;
    }
    // Nested combinator operands recurse; field refs were handled above.
    // 入れ子の結合子オペランドは再帰する。フィールド参照は上で処理済み。
    if (conditionUsesNamespace(operand as FixedPolicyCondition, namespace)) {
      return true;
    }
  }
  return false;
}

// 【補足】オペランド解決の結果。ok: true なら値と説明（ログ用）、ok: false なら欠けた項目名。
type ResolvedOperand =
  | { ok: true; value: number | string | boolean; describe: string }
  | { ok: false; missing: string };

// 【補足】オペランド 1 つを値に解決する。フィールド参照なら context から数値を引き、
// 未知のフィールド・値なし・NaN はすべて「欠落（missing）」扱い。リテラルはそのまま返す。
function resolveOperand(
  operand: unknown,
  context: FixedPolicyConditionContext,
): ResolvedOperand {
  if (Array.isArray(operand)) {
    if (
      operand.length !== 2 ||
      operand[0] !== 'field' ||
      typeof operand[1] !== 'string'
    ) {
      return { ok: false, missing: '<malformed operand>' };
    }
    const field = operand[1];
    if (!KNOWN_FIELDS.has(field)) {
      return { ok: false, missing: field };
    }
    const [namespace, name] = field.split('.') as [
      'resource' | 'request' | 'session' | 'memory',
      string,
    ];
    const value = (
      context[namespace] as Record<string, number | undefined> | undefined
    )?.[name];
    if (typeof value !== 'number' || Number.isNaN(value)) {
      return { ok: false, missing: field };
    }
    return { ok: true, value, describe: field };
  }
  if (
    typeof operand === 'number' ||
    typeof operand === 'string' ||
    typeof operand === 'boolean'
  ) {
    return { ok: true, value: operand, describe: 'value' };
  }
  return { ok: false, missing: '<malformed operand>' };
}

// 【補足】比較 1 つを評価する。どちらかのオペランドが解決できなければ unavailable。
function evaluateComparison(
  operator: ComparisonOperator,
  leftRaw: unknown,
  rightRaw: unknown,
  context: FixedPolicyConditionContext,
): ConditionEvaluation {
  const left = resolveOperand(leftRaw, context);
  const right = resolveOperand(rightRaw, context);
  if (!left.ok || !right.ok) {
    const missing: string[] = [];
    if (!left.ok) missing.push(left.missing);
    if (!right.ok) missing.push(right.missing);
    return unavailable(missing);
  }
  if (operator === '==' || operator === '!=') {
    // Strict (in)equality: a type mismatch between two AVAILABLE values is
    // a determinate not-equal, not an unavailability.
    // 厳密な（不）等価: 「利用可能な」2 値の型が異なる場合は、利用不可ではなく確定的に「等しくない」とする。
    // 【補足】`===` は型変換をしない厳密比較（Java の equals に近いが、数値と文字列は常に不一致）。
    const equal = left.value === right.value;
    return equal === (operator === '==') ? MATCH : NO_MATCH;
  }
  // Ordering requires two finite numbers; anything else cannot be ordered
  // and must not silently collapse to false.
  // 順序比較には有限の数値 2 つが必要。それ以外は順序付けできず、黙って false に潰してはならない。
  if (
    typeof left.value !== 'number' ||
    typeof right.value !== 'number' ||
    !Number.isFinite(left.value) ||
    !Number.isFinite(right.value)
  ) {
    const missing: string[] = [];
    if (typeof left.value !== 'number' || !Number.isFinite(left.value)) {
      missing.push(`${left.describe} (not orderable)`);
    }
    if (typeof right.value !== 'number' || !Number.isFinite(right.value)) {
      missing.push(`${right.describe} (not orderable)`);
    }
    return unavailable(missing);
  }
  switch (operator) {
    case '>':
      return left.value > right.value ? MATCH : NO_MATCH;
    case '>=':
      return left.value >= right.value ? MATCH : NO_MATCH;
    case '<':
      return left.value < right.value ? MATCH : NO_MATCH;
    case '<=':
      return left.value <= right.value ? MATCH : NO_MATCH;
    default: {
      // 【補足】`never` 型への代入は網羅性チェック（exhaustiveness check）。新しい演算子を追加して
      // case を書き忘れるとコンパイルエラーになる。
      const exhaustive: never = operator;
      return unavailable([`unknown operator ${String(exhaustive)}`]);
    }
  }
}

/**
 * Evaluate a `when` condition against a context snapshot. Total function —
 * never throws, even on structurally malformed input (which startup
 * validation rejects; anything that slips through degrades to
 * `unavailable`, the fail-safe outcome).
 *
 * Combinators use strong Kleene logic so `unavailable` propagates only
 * when it is actually decisive: `all` with a false branch is false
 * regardless of an unavailable sibling; `any` with a true branch is true;
 * `!` flips determinate outcomes and passes `unavailable` through.
 *
 * 日本語
 * コンテキストのスナップショットに対して `when` 条件を評価する。全域関数（total function）—
 * 構造的に不正な入力でも決して例外を投げない（起動時の検証がそれを拒否するが、すり抜けたものは
 * フェイルセーフな結果である `unavailable` に縮退する）。
 *
 * 結合子は強クリーネ論理（strong Kleene logic）を使うので、`unavailable` は実際に結果を左右する
 * ときだけ伝播する: false の枝を持つ `all` は、unavailable な兄弟があっても false。true の枝を持つ
 * `any` は true。`!` は確定した結果を反転し、`unavailable` はそのまま通す。
 *
 * 【補足】例: `["all", A, B]` で A=unavailable, B=no_match → no_match（B だけで決まる）。
 * A=unavailable, B=match → unavailable（A の値次第で変わるため）。
 */
export function evaluateFixedPolicyCondition(
  condition: FixedPolicyCondition,
  context: FixedPolicyConditionContext,
): ConditionEvaluation {
  // Deliberately treated as unknown: this total function must handle
  // malformed nodes anyway, and narrowing the tuple union member-by-member
  // buys nothing here.
  // 意図的に unknown として扱う: この全域関数はいずれにせよ不正なノードを扱う必要があり、
  // タプルのユニオン型をメンバーごとに絞り込んでも得るものがないため。
  const node: unknown = condition;
  if (!Array.isArray(node) || node.length === 0) {
    return unavailable(['<malformed condition>']);
  }
  const head = node[0];
  if (head === 'all' || head === 'any') {
    const isAll = head === 'all';
    const missing: string[] = [];
    let sawUnavailable = false;
    for (let i = 1; i < node.length; i++) {
      const result = evaluateFixedPolicyCondition(
        node[i] as FixedPolicyCondition,
        context,
      );
      if (result.outcome === 'unavailable') {
        sawUnavailable = true;
        missing.push(...result.missingFields);
        continue;
      }
      // Dominant outcomes short-circuit: false for `all`, true for `any`.
      // 支配的な結果で短絡評価する: `all` なら false、`any` なら true。
      if (isAll && result.outcome === 'no_match') return NO_MATCH;
      if (!isAll && result.outcome === 'match') return MATCH;
    }
    if (sawUnavailable) return unavailable(missing);
    return isAll ? MATCH : NO_MATCH;
  }
  if (head === '!') {
    if (node.length !== 2) {
      return unavailable(['<malformed condition>']);
    }
    const result = evaluateFixedPolicyCondition(
      node[1] as FixedPolicyCondition,
      context,
    );
    if (result.outcome === 'unavailable') return result;
    return result.outcome === 'match' ? NO_MATCH : MATCH;
  }
  if (isComparisonOperator(head) && node.length === 3) {
    return evaluateComparison(head, node[1], node[2], context);
  }
  return unavailable(['<malformed condition>']);
}

// 【補足】比較オペランド 1 つの構造検証。エラーは errors 配列に追記する（戻り値なし）。
// 順序比較（> >= < <=）のリテラルは有限の数値でなければならない。
function validateOperand(
  raw: unknown,
  operator: ComparisonOperator,
  where: string,
  errors: string[],
): void {
  if (Array.isArray(raw)) {
    if (raw.length !== 2 || raw[0] !== 'field') {
      errors.push(
        `${where}: field reference must be ["field", "<namespace.field>"]`,
      );
      return;
    }
    if (typeof raw[1] !== 'string' || !KNOWN_FIELDS.has(raw[1])) {
      errors.push(`${where}: unknown field ${JSON.stringify(raw[1])}`);
    }
    return;
  }
  if (
    typeof raw !== 'number' &&
    typeof raw !== 'string' &&
    typeof raw !== 'boolean'
  ) {
    errors.push(`${where}: literal must be a number, string, or boolean`);
    return;
  }
  if (operator !== '==' && operator !== '!=') {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      errors.push(
        `${where}: operator "${operator}" requires a finite numeric literal`,
      );
    }
  }
}

/**
 * Structural validation for a raw `when` condition (policy design §13 #5),
 * run at config-normalization time. Returns a list of human-readable
 * errors; empty means valid.
 *
 * 日本語
 * 生の `when` 条件に対する構造検証（ポリシー設計 §13 #5）。設定の正規化時に実行される。
 * 人が読めるエラーのリストを返し、空なら有効。
 * 【補足】./config.ts の正規化処理から呼ばれる。where は "when[1][2]" のようなエラー位置のパス。
 */
export function validateFixedPolicyCondition(
  raw: unknown,
  where = 'when',
): string[] {
  const errors: string[] = [];
  if (isPlainObject(raw)) {
    // Catch the pre-expression object form with a pointed migration hint
    // instead of a generic type error.
    // 旧来のオブジェクト形式（式配列導入前）を、汎用の型エラーではなく的を絞った移行ヒントで捕捉する。
    errors.push(
      `${where}: condition must be an expression array like ` +
        `[">", ["field", "resource.width"], 3000] or ["all", <expr>, ...] ` +
        `(the {left, operator, right} object form is no longer supported)`,
    );
    return errors;
  }
  if (!Array.isArray(raw) || raw.length === 0 || typeof raw[0] !== 'string') {
    errors.push(
      `${where}: condition must be an expression array [operator, ...operands]`,
    );
    return errors;
  }
  const head = raw[0];
  if (head === 'all' || head === 'any') {
    if (raw.length < 2) {
      errors.push(
        `${where}: "${head}" requires at least one operand condition`,
      );
      return errors;
    }
    for (let i = 1; i < raw.length; i++) {
      errors.push(...validateFixedPolicyCondition(raw[i], `${where}[${i}]`));
    }
    return errors;
  }
  if (head === '!') {
    if (raw.length !== 2) {
      errors.push(`${where}: "!" takes exactly one operand condition`);
      return errors;
    }
    errors.push(...validateFixedPolicyCondition(raw[1], `${where}[1]`));
    return errors;
  }
  if (!isComparisonOperator(head)) {
    errors.push(
      `${where}[0]: unknown operator ${JSON.stringify(head)} (expected one ` +
        `of ${COMPARISON_OPERATORS.join(', ')}, all, any, !)`,
    );
    return errors;
  }
  if (raw.length !== 3) {
    errors.push(`${where}: comparison "${head}" takes exactly two operands`);
    return errors;
  }
  validateOperand(raw[1], head, `${where}[1]`, errors);
  validateOperand(raw[2], head, `${where}[2]`, errors);
  return errors;
}
