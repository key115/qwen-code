/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';
import { parseObjectGateValue } from './gateParseUtils.js';

// 【補足】このファイルの役割: リモート設定 'prompt_policy' から「システムプロンプトの組み立て方針」を解析する。
// 方針は 4 種類:
// - bundleByModel: モデルごとのプロンプトバンドル（'full' = 全文 / 'lean' = 簡潔版）
// - sectionGates: 特定のプロンプトセクション（PROMPT_SECTION_GATE_KEYS）を強制的に有効/無効にする
// - behaviorByModel: モデルごとの振る舞い特性フラグ（PROMPT_MODEL_BEHAVIOR_KEYS）とフロントエンド向け指示文
// - behaviorFlags: モデルに依らない振る舞いフラグ（PROMPT_BEHAVIOR_FLAG_KEYS）
// 利用元: packages/harness/core/src/prompts/turn-prompt-resolver.ts、bundle-resolver.ts、behavior-policy.ts
// （ターンごとに getPromptPolicySnapshot() を読んでプロンプトを決める）。
// 解析は厳格で、1 箇所でも不正な値があればポリシー全体を破棄して前回値を維持する（部分適用しない）。

export const PROMPT_POLICY_FEATURE_GATE = 'prompt_policy';

// 【補足】`as const` を付けると配列が readonly のタプル型になり、要素も文字列リテラル型になる。
// 下の `(typeof PROMPT_SECTION_GATE_KEYS)[number]` でその要素のユニオン型（'communication.turn_updates' | ...）を
// 取り出せる。Java の enum に相当する値の集合を、実行時の配列と型の両方で 1 か所に定義する TS の定番手法。
export const PROMPT_SECTION_GATE_KEYS = [
  'communication.turn_updates',
  'behavior.verified_vs_assumed',
  'behavior.act_dont_rederive',
  'behavior.delivering_work',
  'behavior.overcorrection',
  'behavior.tool_argument_json',
  'behavior.autonomy',
] as const;

export type PromptSectionGateKey = (typeof PROMPT_SECTION_GATE_KEYS)[number];
export type RemoteBundleMode = 'full' | 'lean';
export type RemoteSectionMode = 'enable' | 'disable';

export const PROMPT_MODEL_BEHAVIOR_KEYS = [
  'mitigations',
  'frontendGuidance',
  'skillApplicabilityGuidance',
  'modernDefaults',
  'extendedDefaults',
  'turnUpdates',
  'outcomeFirst',
] as const;
export const PROMPT_BEHAVIOR_FLAG_KEYS = [
  'turnUpdates',
  'outcomeFirst',
  'autonomy',
  'autonomyEnabled',
  'deliveringWork',
  'extendedDefaultsDisabled',
  'brief',
] as const;
export type PromptModelBehavior = Readonly<
  Partial<Record<(typeof PROMPT_MODEL_BEHAVIOR_KEYS)[number], boolean>> & {
    frontendGuidanceText?: string;
  }
>;
export type PromptBehaviorFlags = Readonly<
  Partial<Record<(typeof PROMPT_BEHAVIOR_FLAG_KEYS)[number], boolean>>
>;
// 【補足】上の 2 型は「既知キー → boolean」の部分マップ（Partial で全キー省略可、Readonly で変更不可）。
// PromptModelBehavior は `&`（交差型＝両方の型を併せ持つ）で任意の frontendGuidanceText 文字列も持てる。

// 【補足】解析済みのポリシー全体。Object.freeze で凍結された不変のスナップショットとして共有される。
export interface PromptPolicySnapshot {
  readonly bundleByModel: Readonly<Partial<Record<string, RemoteBundleMode>>>;
  readonly sectionGates: Readonly<
    Partial<Record<PromptSectionGateKey, RemoteSectionMode>>
  >;
  /** Explicit traits of the effective model; unknown models do not inherit a profile. （実際に使うモデルの明示的な特性。未知のモデルはどのプロファイルも継承しない） */
  readonly behaviorByModel?: Readonly<Record<string, PromptModelBehavior>>;
  readonly behaviorFlags?: PromptBehaviorFlags;
}

// 【補足】文字列が既知のセクションキーかを判定する型ガード（true なら value の型が PromptSectionGateKey に絞られる）。
export function isPromptSectionGateKey(
  value: string,
): value is PromptSectionGateKey {
  return (PROMPT_SECTION_GATE_KEYS as readonly string[]).includes(value);
}

// 【補足】各マップを浅くコピーして凍結し、不変のスナップショットを作る。任意項目は存在するときだけ含める
// （`...(x && { k: v })` は x が falsy なら何も展開しない）。
function freezePolicy(
  bundleByModel: Partial<Record<string, RemoteBundleMode>>,
  sectionGates: Partial<Record<PromptSectionGateKey, RemoteSectionMode>>,
  behaviorByModel?: Record<string, PromptModelBehavior>,
  behaviorFlags?: PromptBehaviorFlags,
): PromptPolicySnapshot {
  return Object.freeze({
    bundleByModel: Object.freeze({ ...bundleByModel }),
    sectionGates: Object.freeze({ ...sectionGates }),
    ...(behaviorByModel && {
      behaviorByModel: Object.freeze({ ...behaviorByModel }),
    }),
    ...(behaviorFlags && {
      behaviorFlags: Object.freeze({ ...behaviorFlags }),
    }),
  });
}

// 【補足】空ポリシー（何も上書きしない）と、現在のポリシー、最後に解析した生の値（再解析を省くため）。
const EMPTY_PROMPT_POLICY = freezePolicy({}, {});
let currentPromptPolicy = EMPTY_PROMPT_POLICY;
let lastParsedRawValue: unknown;

// 【補足】既知でないキーがあれば警告ログを出す（値自体は無視するだけで、ポリシーは破棄しない）。
// 新しいキーを配信したのにクライアントが古い、といった不一致に気づけるようにするため。
function logUnknownKeys(
  record: Record<string, unknown>,
  known: readonly string[],
  field: string,
): void {
  const unknown = Object.keys(record).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    runLogger.warn('[config-service] Ignoring unknown prompt_policy keys', {
      field,
      keys: unknown,
    });
  }
}

const BUNDLE_MODES: readonly RemoteBundleMode[] = ['full', 'lean'];
const SECTION_MODES: readonly RemoteSectionMode[] = ['enable', 'disable'];

/**
 * 抽出指定 key 上的合法枚举值；遇到非法值返回 undefined（整个 policy 作废）。
 *
 * 日本語
 * 指定したキーについて、許可された列挙値（enum 値）を抽出する。不正な値があれば undefined を返す（ポリシー全体を破棄）。
 * 【補足】<K extends string, M extends string> は「文字列の部分型」に制約したジェネリクス（Java の <K extends ...> と同様）。
 * raw に存在しないキーは単に飛ばす。
 */
function parseModeMap<K extends string, M extends string>(
  raw: Record<string, unknown>,
  keys: readonly K[],
  modes: readonly M[],
): Partial<Record<K, M>> | undefined {
  const entries: Array<[K, M]> = [];
  for (const key of keys) {
    if (!Object.hasOwn(raw, key)) continue;
    const mode = raw[key];
    if (
      typeof mode !== 'string' ||
      !(modes as readonly string[]).includes(mode)
    ) {
      return undefined;
    }
    entries.push([key, mode as M]);
  }
  return Object.fromEntries(entries) as Partial<Record<K, M>>;
}

/**
 * 取出 payload 上的嵌套对象字段。缺省视为空对象，非法值返回 undefined
 * 让整个 policy 作废——校验与取值合成一处，新增字段只需多一行调用。
 *
 * 日本語
 * payload 上の入れ子オブジェクトのフィールドを取り出す。存在しなければ空オブジェクトとみなし、
 * 不正な値なら undefined を返してポリシー全体を破棄させる。検証と取得を 1 か所にまとめているので、
 * フィールドを追加するときは呼び出しを 1 行足すだけで済む。
 */
function nestedRecord(
  payload: Record<string, unknown>,
  field: string,
): Record<string, unknown> | undefined {
  if (!Object.hasOwn(payload, field)) return {};
  const value = payload[field];
  // 嵌套字段必须已经是对象：这里不接受 JSON 字符串，避免双重编码的 payload。
  // 入れ子のフィールドは既にオブジェクトでなければならない。二重エンコードされた payload を避けるため、ここでは JSON 文字列を受け付けない。
  if (typeof value === 'string') return undefined;
  return parseObjectGateValue(value);
}

// 【補足】既知キーの値がすべて boolean であることを検証して凍結したマップを返す。
// 既知キーに boolean 以外が 1 つでもあれば undefined（ポリシー全体を破棄）。未知キーは警告のみで無視する。
function parseBooleanFields<K extends string>(
  raw: Record<string, unknown>,
  keys: readonly K[],
  field: string,
): Readonly<Partial<Record<K, boolean>>> | undefined {
  logUnknownKeys(raw, keys, field);
  const result: Partial<Record<K, boolean>> = {};
  for (const key of keys) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (typeof value !== 'boolean') return undefined;
    result[key] = value;
  }
  return Object.freeze(result);
}

// 【補足】ペイロード全体の解析手順:
// 1. オブジェクト（または JSON 文字列）として解釈。トップレベルの未知キーは警告
// 2. bundleByModel（任意のモデル名 → 'full'|'lean'）と sectionGates（既知セクション → 'enable'|'disable'）を検証
// 3. behaviorByModel があれば、モデルごとに frontendGuidanceText（指定するなら非空文字列）と既知の boolean フラグを検証
//    （`const { frontendGuidanceText, ...flags } = raw` は分割代入＋残余プロパティで、テキストとそれ以外を分ける）
// 4. behaviorFlags があれば既知の boolean フラグを検証
// 5. すべて妥当なら凍結したスナップショットを返す。途中で 1 つでも不正なら undefined
// 例: { "bundleByModel": { "model-a": "lean" }, "sectionGates": { "behavior.autonomy": "disable" } }
export function parsePromptPolicyValue(
  value: unknown,
): PromptPolicySnapshot | undefined {
  const payload = parseObjectGateValue(value);
  if (!payload) return undefined;

  logUnknownKeys(
    payload,
    ['bundleByModel', 'sectionGates', 'behaviorByModel', 'behaviorFlags'],
    'payload',
  );
  const rawBundles = nestedRecord(payload, 'bundleByModel');
  const rawSections = nestedRecord(payload, 'sectionGates');
  if (!rawBundles || !rawSections) return undefined;

  logUnknownKeys(
    rawSections,
    PROMPT_SECTION_GATE_KEYS as readonly string[],
    'sectionGates',
  );

  const bundleByModel = parseModeMap(
    rawBundles,
    Object.keys(rawBundles),
    BUNDLE_MODES,
  );
  const sectionGates = parseModeMap(
    rawSections,
    PROMPT_SECTION_GATE_KEYS,
    SECTION_MODES,
  );
  if (!bundleByModel || !sectionGates) return undefined;

  let behaviorByModel: Record<string, PromptModelBehavior> | undefined;
  if (Object.hasOwn(payload, 'behaviorByModel')) {
    const rawModels = nestedRecord(payload, 'behaviorByModel');
    if (!rawModels) return undefined;
    const entries: Array<[string, PromptModelBehavior]> = [];
    for (const model of Object.keys(rawModels)) {
      const raw = nestedRecord(rawModels, model);
      if (!raw) return undefined;
      const { frontendGuidanceText, ...flags } = raw;
      const text =
        typeof frontendGuidanceText === 'string'
          ? frontendGuidanceText.trim()
          : '';
      if (Object.hasOwn(raw, 'frontendGuidanceText') && !text) return undefined;
      const parsed = parseBooleanFields(
        flags,
        PROMPT_MODEL_BEHAVIOR_KEYS,
        `behaviorByModel.${model}`,
      );
      if (!parsed) return undefined;
      entries.push([
        model,
        text ? Object.freeze({ ...parsed, frontendGuidanceText: text }) : parsed,
      ]);
    }
    behaviorByModel = Object.fromEntries(entries);
  }
  let behaviorFlags: PromptBehaviorFlags | undefined;
  if (Object.hasOwn(payload, 'behaviorFlags')) {
    const rawFlags = nestedRecord(payload, 'behaviorFlags');
    if (!rawFlags) return undefined;
    behaviorFlags = parseBooleanFields(
      rawFlags,
      PROMPT_BEHAVIOR_FLAG_KEYS,
      'behaviorFlags',
    );
    if (!behaviorFlags) return undefined;
  }
  return freezePolicy(
    bundleByModel,
    sectionGates,
    behaviorByModel,
    behaviorFlags,
  );
}

// 【補足】解析できればポリシーを差し替えて true、不正なら警告して false（現在のポリシーは維持）。
function updatePromptPolicyIfValid(value: unknown): boolean {
  const parsed = parsePromptPolicyValue(value);
  if (!parsed) {
    runLogger.warn(
      '[config-service] Ignoring invalid prompt_policy feature gate value',
      { value },
    );
    return false;
  }
  currentPromptPolicy = parsed;
  return true;
}

/**
 * 每个 turn 都会调用：命中同一个原始 gate 值时跳过重新解析，
 * 并直接返回已冻结的快照（无需再拷贝一层）。
 *
 * 日本語
 * 毎ターン呼ばれる。生のゲート値が前回と同じなら再解析を省き、凍結済みのスナップショットを
 * そのまま返す（もう一段コピーする必要はない）。
 * 【補足】値が undefined（未取得）のときは現在のポリシーを返すだけで、空ポリシーには戻さない。
 */
export function getPromptPolicySnapshot(): PromptPolicySnapshot {
  const fresh = getConfigValue(PROMPT_POLICY_FEATURE_GATE);
  if (fresh !== undefined && fresh !== lastParsedRawValue) {
    lastParsedRawValue = fresh;
    updatePromptPolicyIfValid(fresh);
  }
  return currentPromptPolicy;
}

export function registerPromptPolicyFeature(): void {
  subscribeConfigValue(PROMPT_POLICY_FEATURE_GATE, (value) => {
    if (value === undefined) {
      // An explicit removal/invalidation must not retain another identity's
      // last-good policy. Malformed updates still preserve the current policy.
      //
      // 日本語
      // 明示的な削除・無効化の場合、別のアイデンティティ（別ユーザー等）の最後に有効だったポリシーを
      // 保持してはならない。一方、形式が不正な更新では現在のポリシーを維持する。
      currentPromptPolicy = EMPTY_PROMPT_POLICY;
      lastParsedRawValue = undefined;
      return;
    }

    if (updatePromptPolicyIfValid(value)) {
      // Serialised because util.inspect stops at depth 2 and would render
      // nested per-model maps as `[Object]`.
      //
      // 日本語
      // JSON 文字列化している理由: util.inspect は深さ 2 で展開を打ち切り、入れ子のモデル別マップを
      // `[Object]` と表示してしまうため。
      runLogger.log(
        '[config-service] prompt_policy feature gate value received',
        { value: JSON.stringify(value) },
      );
    }
  });
}

// 【補足】テスト専用: モジュール状態を初期化する。
export function _resetPromptPolicyForTesting(): void {
  currentPromptPolicy = EMPTY_PROMPT_POLICY;
  lastParsedRawValue = undefined;
}
