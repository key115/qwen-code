/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MediaPolicyToolDescriptor } from '../../tools/tools.js';
import { ToolNames } from '../../tools/tool-names.js';
import { SchemaValidator } from '../../utils/schemaValidator.js';
import type { OmniModality } from '../recognition.js';
import { STAGING_GRACE_MS } from '../recovery.js';
import { validateFixedPolicyCondition } from './conditions.js';
import type { FixedPolicyCondition } from './conditions.js';
import { isPlainRecord } from './types.js';
import type {
  FixedPolicyOrigin,
  NormalizedFixedPolicy,
  NormalizedOmniProcessingConfig,
  NormalizedOmniProcessingLimits,
  OmniPolicyToolsSettings,
} from './types.js';

/**
 * Startup normalization of `omni.processing` (policy design §13 applicable
 * subset — see the S4 mapping doc §7). Raw settings enter, a fully
 * defaulted and validated {@link NormalizedOmniProcessingConfig} leaves;
 * any violation throws {@link OmniPolicyConfigError} and MUST abort
 * startup — a mis-configured guard must never degrade into delivering
 * over-limit media.
 *
 * 日本語
 * `omni.processing` の起動時正規化（ポリシー設計 §13 の該当部分 — S4 マッピング文書 §7 参照）。
 * 生の設定が入り、既定値がすべて埋められ検証済みの {@link NormalizedOmniProcessingConfig} が出る。
 * 違反があれば {@link OmniPolicyConfigError} を投げ、起動を「必ず」中止する —
 * 設定を誤ったガードが、上限超過のメディアを送ってしまう状態に縮退してはならない。
 *
 * 【補足】このファイルの役割: settings.json の `omni.processing.*`（固定ポリシー、転送ガード、
 * 上限値、ポリシーツール設定）を起動時に一括で厳格検証し、正規化済み設定を作る。
 * 呼び出し元: packages/core/src/config/config.ts（ツールレジストリ生成後に
 * normalizeOmniProcessingConfig を動的 import して呼ぶ）。結果は ./orchestrator.ts や
 * ./model-access.ts が使う。方針は「未知キー・矛盾した設定はすべて起動時エラー（fail closed）」。
 */

/** A configuration error in `omni.processing.*`. Startup-fatal. */
/** 日本語: `omni.processing.*` の設定エラー。起動を中止させる致命的エラー。 */
export class OmniPolicyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OmniPolicyConfigError';
  }
}

/** Per-root derivation budget defaults (policy design §12.2). */
/** 日本語: ルート（元メディア）ごとの派生処理予算の既定値（ポリシー設計 §12.2）。
 * 【補足】同時処理数、出力トークン予約、派生の深さ、ポリシー実行回数、成果物数・合計バイト数（1 GiB）、
 * 転送ガードのパス回数の上限。 */
export const DEFAULT_OMNI_PROCESSING_LIMITS: NormalizedOmniProcessingLimits = {
  maxConcurrentResources: 1,
  reservedOutputTokens: 8192,
  maxLineageDepth: 8,
  maxPolicyRunsPerRoot: 64,
  maxArtifactsPerRoot: 256,
  maxDerivedBytesPerRoot: 1024 * 1024 * 1024,
  maxTransportPasses: 3,
};

const GIB = 1024 * 1024 * 1024;
/** DashScope temporary-upload per-file cap (§13 #18). */
/** 日本語: DashScope 一時アップロードの 1 ファイルあたりの上限（§13 #18）。 */
const MAX_UPLOAD_FILE_BYTES_CEILING = GIB;
/** DashScope temporary uploads live 48h (§13 #19). */
/** 日本語: DashScope の一時アップロードは 48 時間有効（§13 #19）。 */
const MAX_URL_TTL_HOURS = 48;

/** Raw fixed-policy entry shape accepted from settings. Everything
 * optional except `mediaTypes` and `toolName`; unknown keys rejected. */
/** 日本語: 設定から受け付ける固定ポリシーエントリの生の形。`mediaTypes` と `toolName` 以外は
 * すべて省略可能。未知のキーは拒否する。 */
const POLICY_ENTRY_KEYS = new Set([
  'priority',
  'mediaTypes',
  'origins',
  'when',
  'onConditionUnavailable',
  'toolName',
  'arguments',
  'maxRunsPerLineage',
  'onFailure',
  'output',
  'description',
]);
/** Upper bound on a policy `description` — it is injected verbatim into the
 * system prompt, so a runaway string would silently bloat every request. */
/** 日本語: ポリシー `description` の長さ上限 — システムプロンプトにそのまま挿入されるので、
 * 長すぎる文字列は気付かないうちにすべてのリクエストを肥大化させる。 */
const MAX_POLICY_DESCRIPTION_CHARS = 600;
const OUTPUT_KEYS = new Set(['reprocessMedia', 'source', 'artifacts']);
/** Valid `kind:<…>` selector targets in `output.artifacts` — the media
 * modalities plus the non-media `file` artifact kind (transcripts). */
/** 日本語: `output.artifacts` で有効な `kind:<…>` セレクターの対象 — メディアのモダリティ
 * （image/video/audio）と、メディアでない `file` 成果物（文字起こし）の種類。 */
const ARTIFACT_SELECTOR_KINDS = new Set(['image', 'video', 'audio', 'file']);
const MODALITIES: readonly OmniModality[] = ['image', 'video', 'audio'];
const ORIGINS: readonly FixedPolicyOrigin[] = ['user', 'tool', 'policy'];
/** io params are harness-injected per invocation — fixed `arguments`
 * naming them would be overwritten silently, so they are rejected. */
/** 日本語: io パラメーターは呼び出しごとにハーネスが注入する — 固定の `arguments` でそれらを
 * 指定しても黙って上書きされるだけなので、拒否する。 */
const RESERVED_ARGUMENT_KEYS = ['inputPath', 'outputDir', 'resourceId'];

/** Policy ids feed run records and execution origins; keep them to a
 * conservative token charset. */
/** 日本語: ポリシー id は実行記録や実行起点（execution origin）に使われるので、
 * 保守的なトークン文字集合に制限する。 */
const POLICY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * System default policies, registered ONLY as `transportGuard.policies`
 * (decision D7, revised): no `when`, so the guard stage runs them exactly
 * when the final delivery set still exceeds transport limits. This
 * satisfies the mandatory non-empty + three-modality-coverage validation
 * (policy design §10.1). There are NO system-default `fixedPolicies` —
 * preprocessing is pure user-experiment semantics, and a zero-config
 * setup must never trigger a policy below transport limits. Returns a
 * fresh object per call: the entries flow into normalization as raw
 * settings input, which must never share mutable state across calls.
 *
 * 日本語
 * システム既定のポリシー。`transportGuard.policies` としてのみ登録される（決定 D7、改訂版）:
 * `when` を持たないので、ガード段階は最終的な送信セットがまだ転送上限を超えているときに
 * ちょうどそれらを実行する。これにより、必須の「空でない + 3 モダリティを網羅」検証
 * （ポリシー設計 §10.1）を満たす。システム既定の `fixedPolicies` は「無い」— 前処理は純粋に
 * ユーザーの実験的な意味づけであり、設定ゼロの状態で転送上限未満のポリシーが発火してはならない。
 * 呼び出しごとに新しいオブジェクトを返す: エントリは生の設定入力として正規化処理に流れ込むので、
 * 呼び出し間で可変状態を共有してはならない。
 */
export function systemDefaultTransportGuardPolicies(): Record<
  string,
  Record<string, unknown>
> {
  return {
    'image-downsample': {
      mediaTypes: ['image'],
      toolName: ToolNames.OMNI_DOWNSAMPLE_IMAGE,
    },
    'video-downscale': {
      mediaTypes: ['video'],
      toolName: ToolNames.OMNI_DOWNSCALE_VIDEO,
    },
    'audio-downsample': {
      mediaTypes: ['audio'],
      toolName: ToolNames.OMNI_DOWNSAMPLE_AUDIO,
    },
  };
}

/** Raw inputs to normalization, as threaded from settings. */
/** 日本語: 設定から渡される正規化処理への生の入力。 */
export interface RawOmniProcessingSettings {
  /** `omni.processing.fixedPolicies` (id → entry | null tombstone). */
  /** 日本語: id → エントリ、または null（削除マーカー tombstone）。 */
  fixedPolicies?: unknown;
  /** `omni.processing.transportGuard.policies` (id → entry; tombstones
   * are a configuration error — the guard cannot be disabled). */
  /** 日本語: id → エントリ。tombstone（null）は設定エラー — ガードは無効化できない。 */
  transportGuardPolicies?: unknown;
  /** `omni.processing.limits`. */
  /** 日本語: 上記の設定キー（ルートごとの処理上限）。 */
  limits?: unknown;
  /** `omni.processing.policyTools`. */
  /** 日本語: 上記の設定キー（ツールごとの settings/runtime/modelAccess）。 */
  policyTools?: OmniPolicyToolsSettings;
  /** `omni.processing.transportGuard.maxUploadFileBytes`. */
  /** 日本語: 上記の設定キー（アップロード 1 ファイルの最大バイト数）。 */
  maxUploadFileBytes?: number;
  /** `omni.processing.transportGuard.maxEstimatedTokens`
   * (0/unset = token guard disabled). */
  /** 日本語: 0 または未設定ならトークンガードは無効。 */
  maxEstimatedTokens?: number;
  /** `omni.delivery.upload.urlTtlHours`. */
  /** 日本語: 上記の設定キー（アップロード URL キャッシュの有効時間、最大 48 時間）。 */
  urlTtlHours?: number;
}

/** Tool lookup surface normalization validates against (§13 #6/#14: a
 * tool that is unregistered — including excluded via tool filtering — or
 * not a media-policy tool fails normalization). */
/** 日本語: 正規化処理が検証に使うツール参照インターフェース（§13 #6/#14: 未登録のツール —
 * ツールフィルタで除外されたものを含む — や、メディアポリシーツールでないものは正規化に失敗する）。
 * 【補足】本番では ToolRegistry がこの形を満たす。テストでは簡単なスタブを渡せる（構造的型付け）。 */
export interface OmniPolicyToolLookup {
  getTool(name: string):
    | {
        mediaPolicyDescriptor?: MediaPolicyToolDescriptor;
        /** The tool's NATIVE parameter schema (DeclarativeTool's public
         * field) — never the `schema` getter: for media-policy tools that
         * getter is the model-visible projection, which strips
         * lockedArguments and operatorOnly keys, and validating operator
         * config against the projection would reject every legitimate
         * locked/operator-only argument at startup. */
        /** 日本語: ツールの「ネイティブ」パラメータースキーマ（DeclarativeTool の公開フィールド）—
         * `schema` ゲッターではない: メディアポリシーツールではそのゲッターはモデル向けの射影で、
         * lockedArguments と operatorOnly のキーを取り除いている。射影に対して運用者の設定を検証すると、
         * 正当なロック済み/運用者専用の引数を起動時にすべて拒否してしまう。 */
        parameterSchema?: unknown;
      }
    | undefined;
}

// 【補足】戻り値型 never は「必ず例外を投げて戻らない」ことを示す。呼び出し後は TypeScript が
// 制御フロー解析でその分岐を到達不能とみなすので、`fail()` の後の変数は型が絞り込まれる。
function fail(message: string): never {
  throw new OmniPolicyConfigError(message);
}

/** §13 #1: unknown keys are configuration errors, never silently ignored. */
/** 日本語: §13 #1: 未知のキーは設定エラーであり、黙って無視しない。 */
function rejectUnknownKeys(
  record: Record<string, unknown>,
  where: string,
  known: readonly string[],
): void {
  for (const key of Object.keys(record)) {
    if (!known.includes(key)) {
      fail(`${where}: unknown key "${key}"`);
    }
  }
}

// 【補足】正の整数（allowZero 時は 0 以上の整数）であることを検証して返す。第 3 引数は
// 分割代入＋既定値付きのオプションオブジェクト（Java の名前付き引数の代わり）。
function requirePositiveInteger(
  value: unknown,
  where: string,
  { allowZero = false }: { allowZero?: boolean } = {},
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    (allowZero ? value < 0 : value <= 0)
  ) {
    fail(
      `${where}: must be ${allowZero ? 'a non-negative' : 'a positive'} integer (got ${JSON.stringify(value)})`,
    );
  }
  return value;
}

/** ID-merge two policy maps: user entry replaces the whole default entry;
 * `null` tombstones (where allowed) remove it. */
/** 日本語: 2 つのポリシーマップを id 単位で統合する: ユーザーのエントリは既定エントリ全体を置き換え、
 * `null` の tombstone（許可されている場合）は既定エントリを削除する。 */
function mergePolicyMaps(
  defaults: Record<string, Record<string, unknown>>,
  raw: unknown,
  where: string,
  { allowTombstones }: { allowTombstones: boolean },
): Record<string, Record<string, unknown>> {
  // Null prototype: a raw "__proto__" key must become an ordinary own key
  // (handed to normalizePolicy, whose id pattern rejects it) instead of
  // silently re-prototyping the map through the __proto__ setter.
  // 日本語: プロトタイプ無しのオブジェクト: 生の "__proto__" キーは、__proto__ セッター経由で
  // マップのプロトタイプを黙って差し替えるのではなく、普通の自身のキーになる必要がある
  // （その後 normalizePolicy に渡され、id パターンで拒否される）。
  // 【補足】プロトタイプ汚染（prototype pollution）対策。
  const merged: Record<string, Record<string, unknown> | null> = Object.assign(
    Object.create(null),
    defaults,
  );
  if (raw === undefined) {
    return merged as Record<string, Record<string, unknown>>;
  }
  if (!isPlainRecord(raw)) {
    fail(`${where}: must be an object map of policy id → policy`);
  }
  for (const [id, entry] of Object.entries(raw)) {
    if (entry === null) {
      if (!allowTombstones) {
        fail(
          `${where}.${id}: transport guard policies cannot be removed ` +
            `(the guard is mandatory); override the entry instead`,
        );
      }
      delete merged[id];
      continue;
    }
    if (!isPlainRecord(entry)) {
      fail(`${where}.${id}: must be an object (or null to remove a default)`);
    }
    merged[id] = entry;
  }
  return merged as Record<string, Record<string, unknown>>;
}

// 【補足】ポリシーエントリ 1 件を検証・正規化して NormalizedFixedPolicy を返す。stage は
// 'preprocessing'（fixedPolicies）か 'transport_guard'（転送ガード）。検証の主な流れ:
//  1. id とキーの検証 → 2. description → 3. priority/mediaTypes/origins/各種 enum
//  4. output（reprocessMedia/source/artifacts）→ 5. when 条件 → 6. 参照ツールの存在と記述子の整合
//  7. artifacts セレクターがツールの出力で生成可能か → 8. 固定 arguments のスキーマ検証
function normalizePolicy(
  id: string,
  entry: Record<string, unknown>,
  stage: 'preprocessing' | 'transport_guard',
  where: string,
  tools: OmniPolicyToolLookup,
): NormalizedFixedPolicy {
  // §13 #2: unique ids come free with the map shape; the charset check
  // keeps ids safe for run records and log lines.
  // 日本語: §13 #2: id の一意性はマップの形で自動的に保証される。文字集合チェックは
  // id を実行記録やログ行で安全に扱えるようにするため。
  if (!POLICY_ID_PATTERN.test(id)) {
    fail(
      `${where}.${id}: policy id must match ${POLICY_ID_PATTERN} ` +
        `(letters, digits, ".", "_", "-")`,
    );
  }
  // §13 #1: strict structure — unknown keys are errors, not warnings.
  // 日本語: §13 #1: 厳格な構造 — 未知のキーは警告ではなくエラー。
  for (const key of Object.keys(entry)) {
    if (!POLICY_ENTRY_KEYS.has(key)) {
      fail(`${where}.${id}: unknown key "${key}"`);
    }
  }

  // Optional model-facing description (like a tool description): free text
  // explaining what this policy does / when it triggers. Collected into the
  // media-guidance system-prompt section so the model learns the active
  // preprocessing contract straight from configuration.
  // 日本語: 任意のモデル向け説明（ツールの description と同様）: このポリシーが何をするか /
  // いつ発火するかを説明する自由記述。メディアガイダンスのシステムプロンプト節に集められ、
  // モデルは有効な前処理の約束事を設定から直接学ぶ。
  let description: string | undefined;
  if (entry['description'] !== undefined) {
    if (typeof entry['description'] !== 'string') {
      fail(`${where}.${id}.description: must be a string`);
    }
    const trimmed = (entry['description'] as string).trim();
    if (trimmed.length > MAX_POLICY_DESCRIPTION_CHARS) {
      fail(
        `${where}.${id}.description: must be ≤ ${MAX_POLICY_DESCRIPTION_CHARS} ` +
          `characters (got ${trimmed.length})`,
      );
    }
    if (trimmed.length > 0) description = trimmed;
  }

  // §13 #3/#4: legal values and enums.
  // 日本語: §13 #3/#4: 正当な値と列挙値の検証。
  // 【補足】三項演算子の分岐内で fail()（never 型）を呼ぶことで、priority の型は number に絞られる。
  const priority =
    entry['priority'] === undefined
      ? 0
      : typeof entry['priority'] === 'number' &&
          Number.isFinite(entry['priority'])
        ? entry['priority']
        : fail(`${where}.${id}.priority: must be a finite number`);

  const rawMediaTypes = entry['mediaTypes'];
  if (!Array.isArray(rawMediaTypes) || rawMediaTypes.length === 0) {
    fail(`${where}.${id}.mediaTypes: must be a non-empty array`);
  }
  for (const m of rawMediaTypes) {
    if (!MODALITIES.includes(m as OmniModality)) {
      fail(
        `${where}.${id}.mediaTypes: unknown modality ${JSON.stringify(m)} ` +
          `(expected ${MODALITIES.join(', ')})`,
      );
    }
  }
  const mediaTypes = [...new Set(rawMediaTypes as OmniModality[])];

  // 【補足】origins（どこから来たメディアに適用するか）の既定はユーザー入力とツール出力。
  // 'policy'（ポリシーが生成した派生物）は明示指定したときだけ対象になる。
  const rawOrigins = entry['origins'] ?? ['user', 'tool'];
  if (!Array.isArray(rawOrigins) || rawOrigins.length === 0) {
    fail(`${where}.${id}.origins: must be a non-empty array`);
  }
  for (const o of rawOrigins) {
    if (!ORIGINS.includes(o as FixedPolicyOrigin)) {
      fail(
        `${where}.${id}.origins: unknown origin ${JSON.stringify(o)} ` +
          `(expected ${ORIGINS.join(', ')})`,
      );
    }
  }
  const origins = [...new Set(rawOrigins as FixedPolicyOrigin[])];

  const onConditionUnavailable = entry['onConditionUnavailable'] ?? 'skip';
  if (onConditionUnavailable === 'abortTurn') {
    fail(
      `${where}.${id}.onConditionUnavailable: "abortTurn" is not yet ` +
        `supported (design reserves it for a later stage); use "skip" or "run"`,
    );
  }
  if (onConditionUnavailable !== 'skip' && onConditionUnavailable !== 'run') {
    fail(
      `${where}.${id}.onConditionUnavailable: must be "skip" or "run" ` +
        `(got ${JSON.stringify(onConditionUnavailable)})`,
    );
  }

  const onFailure = entry['onFailure'] ?? 'continue';
  if (onFailure !== 'continue' && onFailure !== 'abort') {
    fail(
      `${where}.${id}.onFailure: must be "continue" or "abort" ` +
        `(got ${JSON.stringify(onFailure)})`,
    );
  }

  const maxRunsPerLineage =
    entry['maxRunsPerLineage'] === undefined
      ? 1
      : requirePositiveInteger(
          entry['maxRunsPerLineage'],
          `${where}.${id}.maxRunsPerLineage`,
        );

  const rawOutput = entry['output'] ?? {};
  if (!isPlainRecord(rawOutput)) {
    fail(`${where}.${id}.output: must be an object`);
  }
  // §13 #23: output fields are a closed set with concrete defaults.
  // 日本語: §13 #23: output フィールドは閉じた集合で、具体的な既定値を持つ。
  for (const key of Object.keys(rawOutput)) {
    if (!OUTPUT_KEYS.has(key)) {
      fail(`${where}.${id}.output: unknown key "${key}"`);
    }
  }
  const reprocessMedia = rawOutput['reprocessMedia'] ?? false;
  if (typeof reprocessMedia !== 'boolean') {
    fail(`${where}.${id}.output.reprocessMedia: must be a boolean`);
  }
  const source = rawOutput['source'] ?? 'omit';
  if (source !== 'keep' && source !== 'omit') {
    fail(
      `${where}.${id}.output.source: must be "keep" or "omit" ` +
        `(got ${JSON.stringify(source)})`,
    );
  }
  // §13 #17: transport-guard outputs must replace the offending source —
  // keeping it would re-deliver the very media the guard rejected.
  // 日本語: §13 #17: 転送ガードの出力は問題のある元メディアを置き換えなければならない —
  // 元を残すと、ガードが拒否したまさにそのメディアを再送してしまう。
  if (stage === 'transport_guard' && source !== 'omit') {
    fail(
      `${where}.${id}.output.source: transport guard policies must use ` +
        `"omit" (the over-limit source cannot stay in the delivery set)`,
    );
  }
  // `output.artifacts` selector map (upstream P): selector → action.
  // Unconfigured defaults to include-all — the historical "every
  // derivative delivers" behavior of this stage. Selector producibility
  // (§13 #22/#24) is checked below, once the descriptor is known.
  // 日本語: `output.artifacts` のセレクターマップ（上流 P）: セレクター → アクション。
  // 未設定なら全件 include が既定 — この段階の従来からの「派生物はすべて送る」振る舞い。
  // セレクターが実際に生成可能か（§13 #22/#24）は、下で記述子が分かってから検査する。
  // 【補足】include = モデルへ送る、retain = 保存するが送らない。
  const rawArtifacts = rawOutput['artifacts'];
  let artifacts: Record<string, 'include' | 'retain'>;
  if (rawArtifacts === undefined) {
    artifacts = { '*': 'include' };
  } else {
    if (!isPlainRecord(rawArtifacts)) {
      fail(`${where}.${id}.output.artifacts: must be an object`);
    }
    artifacts = {};
    for (const [selector, action] of Object.entries(rawArtifacts)) {
      const at = `${where}.${id}.output.artifacts["${selector}"]`;
      if (action !== 'include' && action !== 'retain') {
        fail(
          `${at}: must be "include" or "retain" (got ${JSON.stringify(action)})`,
        );
      }
      if (selector === '*') {
        // Default action for artifacts no other selector matches. （日本語: 他のどのセレクターにも一致しない成果物に対する既定アクション。）
      } else if (selector.startsWith('kind:')) {
        const kind = selector.slice('kind:'.length);
        if (!ARTIFACT_SELECTOR_KINDS.has(kind)) {
          fail(
            `${at}: unknown artifact kind "${kind}" ` +
              `(expected one of ${[...ARTIFACT_SELECTOR_KINDS].join(', ')})`,
          );
        }
      } else if (selector.startsWith('role:')) {
        const role = selector.slice('role:'.length);
        if (!POLICY_ID_PATTERN.test(role)) {
          fail(`${at}: invalid role token ${JSON.stringify(role)}`);
        }
      } else {
        fail(
          `${at}: unknown selector (expected "*", "kind:<kind>", or "role:<role>")`,
        );
      }
      artifacts[selector] = action;
    }
  }

  // §13 #5: when-condition structure and field names.
  // 日本語: §13 #5: when 条件の構造とフィールド名の検証（./conditions.ts）。
  let when: FixedPolicyCondition | undefined;
  if (entry['when'] !== undefined) {
    if (stage === 'transport_guard') {
      // Guard policies are triggered by the limit breach itself, never by
      // conditions; a `when` here would silently punch a hole in coverage.
      // 日本語: ガードポリシーは上限超過そのものによって発火し、条件では発火しない。
      // ここで `when` があると、網羅性に気付かれない穴が開いてしまう。
      fail(
        `${where}.${id}.when: transport guard policies must not declare ` +
          `"when" (they run exactly when transport limits are exceeded)`,
      );
    }
    const errors = validateFixedPolicyCondition(
      entry['when'],
      `${where}.${id}.when`,
    );
    if (errors.length > 0) {
      fail(errors.join('; '));
    }
    when = entry['when'] as FixedPolicyCondition;
  }

  // §13 #6 (+#14): the referenced tool must be registered — an excluded
  // (tools.disabled) tool is absent from the registry — and be a
  // media-policy tool.
  // 日本語: §13 #6（+#14）: 参照されたツールは登録済みでなければならない — 除外された
  // （tools.disabled の）ツールはレジストリに存在しない — かつメディアポリシーツールであること。
  const toolName = entry['toolName'];
  if (typeof toolName !== 'string' || toolName.length === 0) {
    fail(`${where}.${id}.toolName: must be a non-empty string`);
  }
  const tool = tools.getTool(toolName);
  if (!tool) {
    fail(
      `${where}.${id}.toolName: tool "${toolName}" is not registered ` +
        `(unknown name, or excluded by tool filtering)`,
    );
  }
  const descriptor = tool.mediaPolicyDescriptor;
  if (!descriptor || descriptor.kind !== 'media_policy') {
    fail(
      `${where}.${id}.toolName: tool "${toolName}" is not a media policy ` +
        `tool (no media_policy descriptor)`,
    );
  }
  // §13 #8: the descriptor must declare a deliverable output at all, and
  // a lossy media output obligates a disclosure text output — otherwise
  // the pipeline could degrade media with no user-visible disclosure.
  // 日本語: §13 #8: 記述子はそもそも送信可能な出力を宣言していなければならず、非可逆（lossy）な
  // メディア出力があるなら開示（disclosure）テキスト出力が必須 — さもないと、パイプラインが
  // ユーザーに見える開示なしにメディアを劣化させうる。
  if (!descriptor.outputs.some((o) => o.required)) {
    fail(
      `${where}.${id}.toolName: tool "${toolName}" declares no required ` +
        `output; a fixed policy cannot rely on it producing anything`,
    );
  }
  const hasLossyMedia = descriptor.outputs.some(
    (o) => o.kind === 'media' && o.lossy,
  );
  const hasDisclosure = descriptor.outputs.some(
    (o) => o.kind === 'text' && o.role === 'disclosure',
  );
  if (hasLossyMedia && !hasDisclosure) {
    fail(
      `${where}.${id}.toolName: tool "${toolName}" declares a lossy media ` +
        `output but no disclosure text output`,
    );
  }
  // The policy's modalities must be servable by the tool.
  // 日本語: ポリシーのモダリティはツールが扱えるものでなければならない。
  for (const m of mediaTypes) {
    if (!descriptor.inputMediaTypes.includes(m)) {
      fail(
        `${where}.${id}.mediaTypes: tool "${toolName}" does not accept ` +
          `"${m}" input (accepts ${descriptor.inputMediaTypes.join(', ')})`,
      );
    }
  }

  // §13 #22/#24: every configured artifact selector must correspond to an
  // output the tool's descriptor can actually produce — a selector that
  // can never match is a configuration error, not a silent no-op. #24 in
  // full: a `role:transcript` selector must point at a bounded, managed
  // UTF-8 text/plain file output.
  // 日本語: §13 #22/#24: 設定されたすべての成果物セレクターは、ツールの記述子が実際に生成できる
  // 出力に対応していなければならない — 決して一致しないセレクターは、黙った no-op ではなく設定エラー。
  // #24 の全文: `role:transcript` セレクターは、上限付き・管理下の UTF-8 text/plain ファイル出力を
  // 指していなければならない。
  // 【補足】直後の `{ ... }` は単なるブロック文で、中の const のスコープを閉じ込めるためのもの。
  {
    const producibleKinds = new Set<string>();
    // role → declaring output spec (first declaration wins, matching the
    // outputs-order semantics of a find): one structure serves BOTH the
    // role-selector existence check and the transcript shape check below.
    // 日本語: role → それを宣言した出力仕様（find の outputs 順の意味に合わせて最初の宣言が優先）:
    // 1 つの構造で、下の role セレクターの存在チェックと文字起こしの形チェックの「両方」を賄う。
    const producibleRoleSpecs = new Map<
      string,
      (typeof descriptor.outputs)[number]
    >();
    for (const o of descriptor.outputs) {
      if (o.kind === 'media') {
        for (const mimeType of o.mimeTypes ?? []) {
          producibleKinds.add(mimeType.split('/')[0]);
        }
        if (o.role && !producibleRoleSpecs.has(o.role)) {
          producibleRoleSpecs.set(o.role, o);
        }
      } else if (o.kind === 'file') {
        producibleKinds.add('file');
        if (o.role && !producibleRoleSpecs.has(o.role)) {
          producibleRoleSpecs.set(o.role, o);
        }
      }
    }
    for (const selector of Object.keys(artifacts)) {
      const at = `${where}.${id}.output.artifacts["${selector}"]`;
      if (selector === '*') continue;
      if (selector.startsWith('kind:')) {
        const kind = selector.slice('kind:'.length);
        if (!producibleKinds.has(kind)) {
          fail(
            `${at}: tool "${toolName}" declares no output of kind "${kind}"`,
          );
        }
        continue;
      }
      const role = selector.slice('role:'.length);
      const spec = producibleRoleSpecs.get(role);
      if (!spec) {
        fail(
          `${at}: tool "${toolName}" declares no artifact output with ` +
            `role "${role}"`,
        );
      }
      if (
        role === 'transcript' &&
        (spec.kind !== 'file' ||
          spec.mimeTypes?.length !== 1 ||
          spec.mimeTypes[0] !== 'text/plain')
      ) {
        fail(
          `${at}: a transcript selector must point at a bounded UTF-8 ` +
            `text/plain file output, but tool "${toolName}" declares ` +
            `role "transcript" differently`,
        );
      }
    }
  }

  // §13 #11: fixed arguments validate against the tool's io-stripped
  // tunable schema; the harness-injected io keys are reserved.
  // 日本語: §13 #11: 固定の引数は、ツールの io を除いた調整可能スキーマで検証する。
  // ハーネスが注入する io キーは予約済み。
  const args = entry['arguments'] ?? {};
  if (!isPlainRecord(args)) {
    fail(`${where}.${id}.arguments: must be an object`);
  }
  for (const reserved of RESERVED_ARGUMENT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(args, reserved)) {
      fail(
        `${where}.${id}.arguments: "${reserved}" is injected by the ` +
          `orchestrator per invocation and must not be configured`,
      );
    }
  }
  if (descriptor.settingsSchema) {
    const schemaError = SchemaValidator.validate(
      descriptor.settingsSchema,
      args,
    );
    if (schemaError) {
      fail(`${where}.${id}.arguments: ${schemaError}`);
    }
  }

  return {
    id,
    priority,
    mediaTypes,
    origins,
    when,
    onConditionUnavailable,
    toolName,
    arguments: args,
    maxRunsPerLineage,
    onFailure,
    output: { reprocessMedia, source, artifacts },
    stage,
    ...(description !== undefined ? { description } : {}),
  };
}

// 【補足】limits を既定値に上書きマージする。未知のキーはエラー、値は正の整数のみ
// （reservedOutputTokens だけは 0 可）。
function normalizeLimits(raw: unknown): NormalizedOmniProcessingLimits {
  if (raw === undefined) {
    return { ...DEFAULT_OMNI_PROCESSING_LIMITS };
  }
  if (!isPlainRecord(raw)) {
    fail('omni.processing.limits: must be an object');
  }
  const limits = { ...DEFAULT_OMNI_PROCESSING_LIMITS };
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.prototype.hasOwnProperty.call(limits, key)) {
      fail(`omni.processing.limits: unknown key "${key}"`);
    }
    limits[key as keyof NormalizedOmniProcessingLimits] =
      requirePositiveInteger(value, `omni.processing.limits.${key}`, {
        // Reserving zero output tokens is odd but not incoherent.
        // 日本語: 出力トークンをゼロ予約するのは奇妙だが、矛盾はしていない。
        allowZero: key === 'reservedOutputTokens',
      });
  }
  return limits;
}

/** A numeric bound with its exclusivity, for the §11.2 range checks. */
/** 日本語: §11.2 の範囲チェック用の、排他性（exclusive かどうか）付きの数値境界。 */
interface NumericBound {
  value: number;
  exclusive: boolean;
}

/** Effective lower bound of a property schema: the tighter of `minimum`
 * and (numeric draft-2020) `exclusiveMinimum` — higher value wins, an
 * exclusive bound beats an inclusive one at the same value. */
/** 日本語: プロパティスキーマの実効的な下限: `minimum` と（数値型の draft-2020）`exclusiveMinimum`
 * のうち厳しい方 — 値が大きい方が勝ち、同じ値なら排他的な境界が包含的な境界に勝つ。 */
function lowerBoundOf(s: Record<string, unknown>): NumericBound | undefined {
  let bound: NumericBound | undefined;
  if (typeof s['minimum'] === 'number') {
    bound = { value: s['minimum'], exclusive: false };
  }
  if (typeof s['exclusiveMinimum'] === 'number') {
    const b = { value: s['exclusiveMinimum'], exclusive: true };
    if (!bound || b.value >= bound.value) bound = b;
  }
  return bound;
}

/** Effective upper bound: the tighter of `maximum` and
 * `exclusiveMaximum` — lower value wins, exclusive beats inclusive. */
/** 日本語: 実効的な上限: `maximum` と `exclusiveMaximum` のうち厳しい方 — 値が小さい方が勝ち、
 * 排他的が包含的に勝つ。 */
function upperBoundOf(s: Record<string, unknown>): NumericBound | undefined {
  let bound: NumericBound | undefined;
  if (typeof s['maximum'] === 'number') {
    bound = { value: s['maximum'], exclusive: false };
  }
  if (typeof s['exclusiveMaximum'] === 'number') {
    const b = { value: s['exclusiveMaximum'], exclusive: true };
    if (!bound || b.value <= bound.value) bound = b;
  }
  return bound;
}

/**
 * §11.2 constraint-VALUE narrowing: given one native property schema and
 * the projection override that will be merged over it
 * (`{...native, ...override}` in model-access.ts), return a description
 * of the first constraint the merge would LOOSEN, or undefined when the
 * merged schema is at least as tight as the native one. Covers the
 * design's "类型、枚举、范围" beyond the property-set check: `type`,
 * `enum` subsets, numeric ranges (minimum/maximum and their exclusive
 * forms considered together), and the minLength/maxLength/
 * minItems/maxItems scalar families.
 *
 * 日本語
 * §11.2 の制約「値」の狭め（narrowing）チェック: ネイティブのプロパティスキーマ 1 つと、
 * その上にマージされる射影の上書き（model-access.ts での `{...native, ...override}`）を受け取り、
 * マージによって「緩む」最初の制約の説明を返す。マージ後のスキーマが少なくともネイティブと同程度に
 * 厳しければ undefined を返す。プロパティ集合のチェックを超えて、設計の「型、列挙、範囲」を
 * カバーする: `type`、`enum` の部分集合、数値範囲（minimum/maximum とその排他形を合わせて考慮）、
 * そして minLength/maxLength/minItems/maxItems のスカラー系。
 * 【補足】モデルに見せるスキーマ（射影）がネイティブより緩いと、モデルが「許される」と思った値で
 * 呼び出し、実行時の検証で毎回失敗する。それを起動時に防ぐのが目的。
 */
function findProjectionLoosening(
  native: Record<string, unknown>,
  override: Record<string, unknown>,
): string | undefined {
  const merged: Record<string, unknown> = { ...native, ...override };

  // Type may not change — a different type is a different surface, not a
  // narrowing. The one true narrowing is integer over number.
  // 日本語: 型は変えてはならない — 違う型は狭めではなく別の面になる。唯一の真の狭めは
  // number を integer にすること。
  if (typeof native['type'] === 'string' && merged['type'] !== native['type']) {
    if (!(native['type'] === 'number' && merged['type'] === 'integer')) {
      return (
        `"type" changes the native type ` +
        `(${JSON.stringify(merged['type'])} vs native "${native['type']}")`
      );
    }
  }

  // enum: the projected value set must be a subset of the native one.
  // 日本語: enum: 射影後の値の集合はネイティブの部分集合でなければならない。
  // 【補足】JSON.stringify で正規化して比較している（オブジェクト値も比較できるように）。
  if (Array.isArray(native['enum'])) {
    if (!Array.isArray(merged['enum'])) {
      return '"enum" replaces the native enum with a non-array';
    }
    const allowed = new Set(native['enum'].map((v) => JSON.stringify(v)));
    const added = merged['enum'].filter((v) => !allowed.has(JSON.stringify(v)));
    if (added.length > 0) {
      return (
        `"enum" adds values the native enum does not allow ` +
        `(${added.map((v) => JSON.stringify(v)).join(', ')})`
      );
    }
  }

  // Numeric range: the merged effective bounds may not extend past the
  // native effective bounds.
  // 日本語: 数値範囲: マージ後の実効境界はネイティブの実効境界を越えて広がってはならない。
  const nativeLower = lowerBoundOf(native);
  if (nativeLower) {
    const mergedLower = lowerBoundOf(merged);
    if (
      !mergedLower ||
      mergedLower.value < nativeLower.value ||
      (mergedLower.value === nativeLower.value &&
        nativeLower.exclusive &&
        !mergedLower.exclusive)
    ) {
      return (
        `the lower bound loosens the native one ` +
        `(${mergedLower?.value ?? 'none'} vs native ${nativeLower.value})`
      );
    }
  }
  const nativeUpper = upperBoundOf(native);
  if (nativeUpper) {
    const mergedUpper = upperBoundOf(merged);
    if (
      !mergedUpper ||
      mergedUpper.value > nativeUpper.value ||
      (mergedUpper.value === nativeUpper.value &&
        nativeUpper.exclusive &&
        !mergedUpper.exclusive)
    ) {
      return (
        `the upper bound loosens the native one ` +
        `(${mergedUpper?.value ?? 'none'} vs native ${nativeUpper.value})`
      );
    }
  }

  // Scalar tightness families: min* may not shrink, max* may not grow.
  // 日本語: スカラーの厳しさ系: min* は小さくしてはならず、max* は大きくしてはならない。
  for (const key of ['minLength', 'minItems'] as const) {
    const n = native[key];
    if (typeof n !== 'number') continue;
    const m = merged[key];
    if (typeof m !== 'number' || m < n) {
      return `"${key}" loosens the native constraint (${JSON.stringify(m)} vs native ${n})`;
    }
  }
  for (const key of ['maxLength', 'maxItems'] as const) {
    const n = native[key];
    if (typeof n !== 'number') continue;
    const m = merged[key];
    if (typeof m !== 'number' || m > n) {
      return `"${key}" loosens the native constraint (${JSON.stringify(m)} vs native ${n})`;
    }
  }
  return undefined;
}

// 【補足】`omni.processing.policyTools`（ツールごとの settings / runtime / modelAccess）を検証する。
// modelAccess はメディアポリシーツールをモデルから直接呼べるようにする設定で、詳細は ./model-access.ts。
function validatePolicyTools(
  policyTools: OmniPolicyToolsSettings | undefined,
  tools: OmniPolicyToolLookup,
): void {
  if (policyTools === undefined) return;
  if (!isPlainRecord(policyTools)) {
    fail('omni.processing.policyTools: must be an object map');
  }
  for (const [toolName, entry] of Object.entries(policyTools)) {
    const where = `omni.processing.policyTools.${toolName}`;
    if (entry === null) continue; // scope-merge tombstone （日本語: スコープ統合時の削除マーカー（tombstone））
    if (!isPlainRecord(entry)) {
      fail(`${where}: must be an object`);
    }
    const tool = tools.getTool(toolName);
    if (!tool?.mediaPolicyDescriptor) {
      fail(`${where}: "${toolName}" is not a registered media policy tool`);
    }
    const descriptor = tool.mediaPolicyDescriptor;

    // §13 #1: unknown keys are errors — a typo like "settigns" or
    // "modelaccess" would otherwise read as absent downstream and the
    // intended configuration would silently never take effect.
    // 日本語: §13 #1: 未知のキーはエラー — "settigns" や "modelaccess" のようなタイプミスは、
    // 下流では存在しないものとして読まれ、意図した設定が黙って効かなくなってしまう。
    rejectUnknownKeys(entry, where, ['settings', 'runtime', 'modelAccess']);

    // §13 #7: tool-level settings validate against the settingsSchema.
    // 日本語: §13 #7: ツールレベルの settings は settingsSchema で検証する。
    if (entry['settings'] !== undefined) {
      if (!isPlainRecord(entry['settings'])) {
        fail(`${where}.settings: must be an object`);
      }
      if (descriptor.settingsSchema) {
        const error = SchemaValidator.validate(
          descriptor.settingsSchema,
          entry['settings'],
        );
        if (error) {
          fail(`${where}.settings: ${error}`);
        }
      }
    }

    if (entry['runtime'] !== undefined) {
      if (!isPlainRecord(entry['runtime'])) {
        fail(`${where}.runtime: must be an object`);
      }
      rejectUnknownKeys(entry['runtime'], `${where}.runtime`, ['timeoutMs']);
      const timeoutMs = entry['runtime']['timeoutMs'];
      if (timeoutMs !== undefined) {
        requirePositiveInteger(timeoutMs, `${where}.runtime.timeoutMs`);
        // §5 staging lifecycle: the startup sweep treats staging entries
        // older than STAGING_GRACE_MS as crash leftovers. A tool allowed
        // to run longer than the grace window could have its live staging
        // directory deleted out from under it by another process.
        // 日本語: §5 のステージングのライフサイクル: 起動時のスイープは STAGING_GRACE_MS より古い
        // ステージングエントリをクラッシュの残骸として扱う。猶予期間より長く実行できるツールは、
        // 別のプロセスによって実行中のステージングディレクトリを削除されてしまう可能性がある。
        if ((timeoutMs as number) >= STAGING_GRACE_MS) {
          fail(
            `${where}.runtime.timeoutMs: must be below the staging sweep ` +
              `grace window (${STAGING_GRACE_MS}ms) so a live invocation's ` +
              `staging directory is never reclaimed mid-run`,
          );
        }
      }
    }

    const modelAccess = entry['modelAccess'];
    if (modelAccess === undefined) continue;
    if (!isPlainRecord(modelAccess)) {
      fail(`${where}.modelAccess: must be an object`);
    }
    rejectUnknownKeys(modelAccess, `${where}.modelAccess`, [
      'enabled',
      'description',
      'defaultArguments',
      'lockedArguments',
      'parameterSchema',
      'output',
    ]);
    const defaults = modelAccess['defaultArguments'];
    const locked = modelAccess['lockedArguments'];
    if (defaults !== undefined && !isPlainRecord(defaults)) {
      fail(`${where}.modelAccess.defaultArguments: must be an object`);
    }
    if (locked !== undefined && !isPlainRecord(locked)) {
      fail(`${where}.modelAccess.lockedArguments: must be an object`);
    }
    // §13 #21: a key cannot be both defaulted (model may override) and
    // locked (model must not name it) — the combination is contradictory.
    // 日本語: §13 #21: あるキーを既定値あり（モデルが上書き可能）かつロック（モデルが指定してはならない）
    // の両方にはできない — その組み合わせは矛盾している。
    if (isPlainRecord(defaults) && isPlainRecord(locked)) {
      const conflicts = Object.keys(defaults).filter((k) =>
        Object.prototype.hasOwnProperty.call(locked, k),
      );
      if (conflicts.length > 0) {
        fail(
          `${where}.modelAccess: ${conflicts
            .map((k) => `"${k}"`)
            .join(', ')} present in both defaultArguments and ` +
            `lockedArguments`,
        );
      }
    }
    const nativeSchema = tool.parameterSchema;
    const nativeProperties =
      isPlainRecord(nativeSchema) && isPlainRecord(nativeSchema['properties'])
        ? nativeSchema['properties']
        : undefined;
    // defaultArguments/lockedArguments are merged into every invocation's
    // args (defaults + caller args + locked), so a key the tool's native
    // schema does not declare, or a value its sub-schema rejects, would
    // fail EVERY invocation at build time. Catch the misconfiguration at
    // startup instead of per-call. `required` is intentionally dropped:
    // these records are partial arg sets, the io params arrive per-run.
    // 日本語: defaultArguments/lockedArguments はすべての呼び出しの引数にマージされる
    // （既定値 + 呼び出し元の引数 + ロック値）。そのため、ツールのネイティブスキーマが宣言していないキーや、
    // サブスキーマが拒否する値があると、構築時に「毎回」呼び出しが失敗する。この設定ミスを呼び出しごと
    // ではなく起動時に捕捉する。`required` は意図的に外す: これらは部分的な引数集合であり、
    // io パラメーターは実行ごとに届くため。
    if (nativeProperties !== undefined) {
      for (const [label, record] of [
        ['defaultArguments', defaults],
        ['lockedArguments', locked],
      ] as const) {
        if (!isPlainRecord(record)) continue;
        const error = SchemaValidator.validate(
          {
            type: 'object',
            properties: nativeProperties,
            additionalProperties: false,
          },
          record,
        );
        if (error) {
          fail(`${where}.modelAccess.${label}: ${error}`);
        }
      }
    }
    // §13 #20: the model-visible projection may only narrow the native
    // schema — a property the native schema does not declare cannot be
    // introduced by projection.
    // 日本語: §13 #20: モデル向けの射影はネイティブスキーマを狭めることしかできない —
    // ネイティブスキーマが宣言していないプロパティを射影で追加することはできない。
    const projection = modelAccess['parameterSchema'];
    if (projection !== undefined) {
      if (!isPlainRecord(projection)) {
        fail(`${where}.modelAccess.parameterSchema: must be an object`);
      }
      const projectionProps = isPlainRecord(projection['properties'])
        ? Object.keys(projection['properties'])
        : [];
      const nativeProps =
        nativeProperties !== undefined
          ? new Set(Object.keys(nativeProperties))
          : new Set<string>();
      const introduced = projectionProps.filter((p) => !nativeProps.has(p));
      if (introduced.length > 0) {
        fail(
          `${where}.modelAccess.parameterSchema: ${introduced
            .map((p) => `"${p}"`)
            .join(', ')} not present in the tool's native schema ` +
            `(projection may only narrow)`,
        );
      }
      // §11.2 in full: narrowing covers constraint VALUES, not just the
      // property set. The declaration merges each projected property's
      // keys over the native ones (model-access.ts), so an override
      // carrying a looser bound would promise the model a range the
      // native per-call validation then rejects — the exact per-call
      // misconfiguration this startup check exists to prevent.
      // 日本語: §11.2 の全文: 狭めはプロパティ集合だけでなく制約の「値」にも及ぶ。宣言処理は
      // 射影された各プロパティのキーをネイティブのキーの上にマージする（model-access.ts）ので、
      // より緩い境界を持つ上書きは、ネイティブの呼び出しごとの検証が後で拒否する範囲をモデルに
      // 約束してしまう — まさにこの起動時チェックが防ぐための、呼び出しごとの設定ミスである。
      if (
        isPlainRecord(projection['properties']) &&
        nativeProperties !== undefined
      ) {
        for (const [prop, override] of Object.entries(
          projection['properties'],
        )) {
          const native = nativeProperties[prop];
          if (!isPlainRecord(override) || !isPlainRecord(native)) continue;
          const loosening = findProjectionLoosening(native, override);
          if (loosening !== undefined) {
            fail(
              `${where}.modelAccess.parameterSchema.properties.${prop}: ` +
                `${loosening} (projection may only narrow)`,
            );
          }
        }
      }
    }
  }
}

/**
 * Normalize and validate the full `omni.processing` configuration.
 * Called once at startup (after the tool registry exists); throws
 * {@link OmniPolicyConfigError} on any violation.
 *
 * 日本語
 * `omni.processing` 設定全体を正規化・検証する。起動時に 1 回呼ばれ（ツールレジストリ生成後）、
 * 違反があれば {@link OmniPolicyConfigError} を投げる。
 * 【補足】呼び出し元: packages/core/src/config/config.ts。処理順: 転送ガードの数値上限 →
 * limits → policyTools → ポリシーマップの統合（fixed は既定なし、guard はシステム既定 +
 * ユーザー上書き）→ 各ポリシーの正規化 → ガードのモダリティ網羅性 → reprocessMedia の整合性。
 */
export function normalizeOmniProcessingConfig(
  raw: RawOmniProcessingSettings,
  tools: OmniPolicyToolLookup,
): NormalizedOmniProcessingConfig {
  // §13 #18: the upload byte ceiling cannot exceed the channel's own cap.
  // 日本語: §13 #18: アップロードのバイト上限はチャネル自身の上限を超えてはならない。
  if (raw.maxUploadFileBytes !== undefined) {
    const bytes = requirePositiveInteger(
      raw.maxUploadFileBytes,
      'omni.processing.transportGuard.maxUploadFileBytes',
    );
    if (bytes > MAX_UPLOAD_FILE_BYTES_CEILING) {
      fail(
        `omni.processing.transportGuard.maxUploadFileBytes: ${bytes} exceeds ` +
          `the DashScope per-file upload cap (${MAX_UPLOAD_FILE_BYTES_CEILING})`,
      );
    }
  }
  // Token-guard threshold: settings load performs no runtime type checks,
  // and guard.ts compares with `<=`/`>` — a string here would make both
  // comparisons false and silently disable the guard (fail-open). Reject
  // anything but a finite number ≥ 0 (0/unset = guard disabled).
  // 日本語: トークンガードのしきい値: 設定の読み込みは実行時の型チェックを行わず、guard.ts は
  // `<=`/`>` で比較する — ここが文字列だと両方の比較が false になり、ガードが黙って無効化される
  // （fail-open）。有限の 0 以上の数値以外はすべて拒否する（0/未設定 = ガード無効）。
  if (raw.maxEstimatedTokens !== undefined) {
    const tokens = raw.maxEstimatedTokens;
    if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) {
      fail(
        `omni.processing.transportGuard.maxEstimatedTokens: must be a ` +
          `finite number >= 0, where 0 disables the token guard ` +
          `(got ${JSON.stringify(tokens)})`,
      );
    }
  }
  // §13 #19: cached URLs must not outlive the channel's 48h validity.
  // 日本語: §13 #19: キャッシュした URL がチャネルの 48 時間の有効期限より長生きしてはならない。
  if (raw.urlTtlHours !== undefined) {
    const ttl = raw.urlTtlHours;
    if (
      typeof ttl !== 'number' ||
      !Number.isFinite(ttl) ||
      ttl < 0 ||
      ttl > MAX_URL_TTL_HOURS
    ) {
      fail(
        `omni.delivery.upload.urlTtlHours: must be a number between 0 and ` +
          `${MAX_URL_TTL_HOURS} (got ${JSON.stringify(ttl)})`,
      );
    }
  }

  const limits = normalizeLimits(raw.limits);
  validatePolicyTools(raw.policyTools, tools);

  // No system defaults on the fixedPolicies side (D7 revised): with no
  // configuration, preprocessing has zero policies and never runs.
  // 日本語: fixedPolicies 側にはシステム既定が無い（D7 改訂版）: 設定が無ければ、
  // 前処理のポリシーはゼロで、決して実行されない。
  const fixedMap = mergePolicyMaps(
    {},
    raw.fixedPolicies,
    'omni.processing.fixedPolicies',
    { allowTombstones: true },
  );
  const guardMap = mergePolicyMaps(
    systemDefaultTransportGuardPolicies(),
    raw.transportGuardPolicies,
    'omni.processing.transportGuard.policies',
    { allowTombstones: false },
  );

  const fixedPolicies = Object.entries(fixedMap).map(([id, entry]) =>
    normalizePolicy(
      id,
      entry,
      'preprocessing',
      'omni.processing.fixedPolicies',
      tools,
    ),
  );
  const transportGuardPolicies = Object.entries(guardMap).map(([id, entry]) =>
    normalizePolicy(
      id,
      entry,
      'transport_guard',
      'omni.processing.transportGuard.policies',
      tools,
    ),
  );

  // §13 #15/#16: the merged guard set must exist and must cover every
  // modality the pipeline can deliver — a modality without a guard policy
  // would fail closed with no degradation path.
  // 日本語: §13 #15/#16: 統合後のガードセットは存在し、パイプラインが送りうるすべての
  // モダリティを網羅していなければならない — ガードポリシーの無いモダリティは、
  // 縮退経路なしで fail closed（送信拒否）になってしまう。
  if (transportGuardPolicies.length === 0) {
    fail(
      'omni.processing.transportGuard.policies: must not be empty ' +
        '(the transport guard is mandatory)',
    );
  }
  const covered = new Set(
    transportGuardPolicies.flatMap((policy) => policy.mediaTypes),
  );
  const uncovered = MODALITIES.filter((m) => !covered.has(m));
  if (uncovered.length > 0) {
    fail(
      `omni.processing.transportGuard.policies: no guard policy covers ` +
        `${uncovered.join(', ')} — the merged set must cover image, video, ` +
        `and audio`,
    );
  }

  // `output.reprocessMedia` re-enters derivatives into matching with
  // origin 'policy'. Within a set where no policy accepts that origin the
  // flag can never take effect — a silent misconfiguration, so it fails
  // like every other contradictory setting. Each stage runs with its own
  // policy set, so the check is per set.
  // 日本語: `output.reprocessMedia` は派生物を origin 'policy' として照合に再投入する。
  // その origin を受け付けるポリシーが 1 つも無いセットでは、このフラグは決して効果を持たない —
  // 気付かれない設定ミスなので、他の矛盾した設定と同様にエラーにする。各段階はそれぞれの
  // ポリシーセットで実行されるので、チェックはセットごとに行う。
  for (const [where, set] of [
    ['omni.processing.fixedPolicies', fixedPolicies],
    ['omni.processing.transportGuard.policies', transportGuardPolicies],
  ] as const) {
    const inert = set.filter((p) => p.output.reprocessMedia);
    if (inert.length > 0 && !set.some((p) => p.origins.includes('policy'))) {
      fail(
        `${where}: ${inert.map((p) => `"${p.id}"`).join(', ')} sets ` +
          `output.reprocessMedia, but no policy in this set accepts ` +
          `origin "policy" — derivatives would re-enter matching and ` +
          `never match. Add "policy" to some policy's origins or drop ` +
          `reprocessMedia.`,
      );
    }
  }

  return { fixedPolicies, transportGuardPolicies, limits };
}
