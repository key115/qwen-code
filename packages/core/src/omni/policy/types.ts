/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Omni policy-pipeline protocol types.
 *
 * The wire-facing pieces live where their consumers already are —
 * `ToolExecutionOrigin` / `PolicyArtifactBatch` next to the scheduler
 * protocol in core/turn.ts, `MediaPolicyToolDescriptor` next to the tool
 * framework in tools/tools.ts — and are re-exported here so omni code can
 * import everything policy-related from one place.
 *
 * 日本語
 * omni ポリシーパイプラインのプロトコル型。
 *
 * 外部とやり取りする部品は、すでに利用者がいる場所に置いてある —
 * `ToolExecutionOrigin` / `PolicyArtifactBatch` はスケジューラのプロトコルと並べて
 * core/turn.ts に、`MediaPolicyToolDescriptor` はツールフレームワークと並べて
 * tools/tools.ts に — そしてここで再エクスポートし、omni のコードがポリシー関連を
 * すべて 1 か所から import できるようにしている。
 */

// 【補足】このファイルの役割: 固定ポリシー（fixed policy。設定に書かれた
// 「メディアに対して自動で実行する前処理ルール」）の正規化済み型と、settings の生の型、
// 構造的な Config ビュー型を定義する。主な利用元: policy/config.ts（正規化）、
// policy/orchestrator.ts（実行）、policy/model-access.ts、omni/index.ts、omni/reactive-degrade.ts。
// 【補足】`export type { ... } from` は型だけの再エクスポート（verbatimModuleSyntax 下で
// 実行時コードに残らない）。Java のような実体のある import とは異なり、ビルド後は消える。

export type {
  ToolExecutionOrigin,
  PolicyArtifactBatch,
} from '../../core/turn.js';
export type {
  MediaPolicyToolDescriptor,
  MediaPolicyToolOutputSpec,
} from '../../tools/tools.js';
export type {
  ComparisonCondition,
  ComparisonOperator,
  ConditionEvaluation,
  ConditionOperand,
  FixedPolicyCondition,
  FixedPolicyConditionContext,
  FixedPolicyField,
} from './conditions.js';

import type { FixedPolicyCondition } from './conditions.js';
import type { OmniModality } from '../recognition.js';

/** Provenance labels a fixed policy can match on: `user` = user-attached
 * input, `tool` = tool-result media, `policy` = a derivative produced by
 * another fixed policy.
 * （固定ポリシーがマッチ対象にできる由来（provenance）ラベル: `user` = ユーザーが添付した
 * 入力、`tool` = ツール結果に含まれるメディア、`policy` = 別の固定ポリシーが生成した派生物。）
 * 【補足】文字列リテラルのユニオン型。Java の enum に相当するが実行時の値は単なる文字列。 */
export type FixedPolicyOrigin = 'user' | 'tool' | 'policy';

/**
 * One fixed policy AFTER config normalization (policy design §8): every
 * field present, defaults applied, structure validated. The orchestrator
 * consumes only this shape — raw settings never reach it.
 *
 * 日本語
 * 設定の正規化（ポリシー設計 §8）を「終えた後」の固定ポリシー 1 件: すべてのフィールドが
 * 揃い、既定値が適用され、構造が検証済み。オーケストレーター（policy/orchestrator.ts）は
 * この形だけを扱い、生の settings が直接届くことはない。
 */
export interface NormalizedFixedPolicy {
  /** Unique id (settings key). Ties run records, staging dirs and the
   * `fixed_policy` execution origin back to their configuration.
   * （一意な ID（settings のキー）。実行記録、ステージング用ディレクトリ、
   * `fixed_policy` 実行起点（execution origin）を元の設定に結び付ける。） */
  id: string;
  /** Bigger runs first; ties broken by id (ascending) for determinism. （大きい値ほど先に実行。同値なら決定性のため id の昇順） */
  priority: number;
  /** Modalities the policy applies to. （ポリシーを適用するモダリティ（画像/音声/動画等）） */
  mediaTypes: OmniModality[];
  /** Resource provenances the policy applies to. （ポリシーを適用するリソースの由来） */
  origins: FixedPolicyOrigin[];
  /** Optional model-facing description (like a tool description): free text
   * explaining what the policy does / when it triggers. Collected into the
   * media-guidance system-prompt section so the model learns the active
   * preprocessing contract from configuration. Absent when unconfigured.
   * （任意の、モデル向け説明文（ツール説明と同様）: ポリシーが何をし、いつ発動するかを
   * 説明する自由記述。media-guidance のシステムプロンプト節に集められ、モデルが設定から
   * 有効な前処理の取り決めを学べるようにする。未設定なら存在しない。） */
  description?: string;
  /** Optional condition; absent means "always applies". （任意の条件。無ければ「常に適用」） */
  when?: FixedPolicyCondition;
  /** What to do when `when` cannot be decided (default: skip). （`when` を判定できないときの動作（既定: skip＝実行しない）） */
  onConditionUnavailable: 'skip' | 'run';
  /** Media-policy tool the policy invokes. （ポリシーが呼び出すメディアポリシーツール名） */
  toolName: string;
  /** Fixed tool arguments (io params are injected per invocation). （固定のツール引数。入出力パラメータは呼び出しごとに注入される） */
  arguments: Record<string, unknown>;
  /** Max executions of THIS policy along one derivation chain. （1 つの派生チェーン上で「このポリシー」を実行できる最大回数。無限ループ防止） */
  maxRunsPerLineage: number;
  /** Failure behavior: keep the source in the delivery set and move on,
   * or abort the whole media delivery.
   * （失敗時の動作: 元メディアを配信セットに残して先へ進む（continue）か、
   * メディア配信全体を中止する（abort）か。） */
  onFailure: 'continue' | 'abort';
  output: {
    /** Whether derivatives re-enter policy matching. （派生物を再びポリシーのマッチングにかけるか） */
    reprocessMedia: boolean;
    /** Whether the source stays in the delivery set alongside the
     * derivatives (`keep`) or is replaced by them (`omit`).
     * （元メディアを派生物と一緒に配信セットに残す（`keep`）か、派生物で置き換える（`omit`）か。） */
    source: 'keep' | 'omit';
    /**
     * Per-artifact delivery decision (upstream P output.artifacts):
     * selector → action. Selectors are `role:<role>` (matches the
     * artifact's `metadata.omniRole`), `kind:<image|audio|video|file>`,
     * or `*`; most-specific wins (role > kind > `*`), and an artifact no
     * selector matches is retained (registered but not delivered).
     * Defaults to `{'*': 'include'}` when unconfigured — the historical
     * "every derivative delivers" behavior.
     *
     * 日本語
     * 成果物（artifact）ごとの配信判断（上流 P の output.artifacts）: セレクタ → アクション。
     * セレクタは `role:<role>`（成果物の `metadata.omniRole` に一致）、
     * `kind:<image|audio|video|file>`、または `*`。最も具体的なものが優先され
     * （role > kind > `*`）、どのセレクタにも一致しない成果物は retain
     * （登録はするが配信しない）になる。未設定時の既定は `{'*': 'include'}` で、
     * 従来の「すべての派生物を配信する」挙動になる。
     */
    artifacts: Record<string, 'include' | 'retain'>;
  };
  /** Pipeline stage the policy runs in. Transport-guard policies fail
   * closed regardless of `onFailure`.
   * （ポリシーが実行されるパイプライン段階。transport-guard 段階のポリシーは
   * `onFailure` に関係なくフェイルクローズ（失敗時は安全側＝送らない）になる。）
   * 【補足】preprocessing はモデル送信前の前処理、transport_guard は送信可能な
   * サイズ/形式に収めるための最終防衛段階【推測】。 */
  stage: 'preprocessing' | 'transport_guard';
}

/** Normalized `omni.processing.limits` — per-root derivation budgets
 * (policy design §12.2). Every field concrete after normalization.
 * （正規化済みの `omni.processing.limits` — ルートリソースごとの派生予算
 * （ポリシー設計 §12.2）。正規化後はすべてのフィールドが具体値を持つ。） */
export interface NormalizedOmniProcessingLimits {
  /** Media resources processed by policies in parallel per request. （1 リクエストあたり並列でポリシー処理するメディアリソース数） */
  maxConcurrentResources: number;
  /** Tokens reserved for model output when computing
   * `session.availableContextTokens` for when-conditions.
   * （when 条件用の `session.availableContextTokens` を計算する際に、モデル出力用として
   * 予約しておくトークン数。） */
  reservedOutputTokens: number;
  /** Maximum derivation chain length from a root resource. （ルートリソースからの派生チェーンの最大長） */
  maxLineageDepth: number;
  /** Maximum policy invocations per root within one orchestrator run. （オーケストレーター 1 回の実行内でのルートごとの最大ポリシー呼び出し数） */
  maxPolicyRunsPerRoot: number;
  /** Maximum derived artifacts per root within one orchestrator run. （オーケストレーター 1 回の実行内でのルートごとの最大派生成果物数） */
  maxArtifactsPerRoot: number;
  /** Byte budget for derived artifacts per root within one run. （1 回の実行内でのルートごとの派生成果物の合計バイト予算） */
  maxDerivedBytesPerRoot: number;
  /** Maximum transport-guard passes per resource before explicit
   * omission.
   * （明示的に除外（omit）するまでに、1 リソースあたり transport-guard を通す最大回数。） */
  maxTransportPasses: number;
}

/** Normalized `omni.processing` view the pipeline consumes. （パイプラインが消費する、正規化済みの `omni.processing` ビュー） */
export interface NormalizedOmniProcessingConfig {
  fixedPolicies: NormalizedFixedPolicy[];
  transportGuardPolicies: NormalizedFixedPolicy[];
  limits: NormalizedOmniProcessingLimits;
}

/** Structural Config view for the processing config accessor (optional so
 * stub configs and embedders without omni settings keep working; the real
 * accessor lands with config normalization).
 * （処理設定アクセサ用の構造的な Config ビュー。スタブ設定や omni 設定を持たない
 * 組み込み先（embedder）でも動くようにオプショナルにしている。本物のアクセサは
 * 設定正規化と一緒に入る。）
 * 【補足】現在は packages/core/src/config/config.ts の Config.getOmniProcessingConfig()
 * として実装済み。TypeScript は構造的型付け（structural typing）なので、Config クラスが
 * この interface を implements していなくても、同名メソッドを持てば代入できる。
 * 呼び出し側は `config.getOmniProcessingConfig?.()` のようにオプショナル呼び出しする。 */
export interface OmniProcessingConfigView {
  getOmniProcessingConfig?: () => NormalizedOmniProcessingConfig | undefined;
}

/**
 * Raw (pre-normalization) shape of one
 * `omni.processing.policyTools.<toolName>` settings entry. Full semantic
 * validation happens in the config-normalization pass; these types only
 * capture the structure the lenient readers navigate.
 *
 * 日本語
 * `omni.processing.policyTools.<toolName>` 設定エントリ 1 件の、生の（正規化前の）形。
 * 意味的な完全検証は設定正規化パスで行う。これらの型は、寛容な（lenient）読み取り処理が
 * たどる構造を表すだけ。
 * 【補足】この interface はそのうち modelAccess 部分（モデルからツールを呼べるかの設定）。
 */
export interface OmniPolicyToolModelAccessSettings {
  /** Whether the model (and direct client calls) may invoke the tool.
   * Default: false — media-policy tools are fixed-policy-only unless
   * explicitly opened up.
   * （モデル（および直接のクライアント呼び出し）がこのツールを呼び出せるか。
   * 既定: false — メディアポリシーツールは明示的に開放しない限り固定ポリシー専用。） */
  enabled?: boolean;
  /** Overrides the tool description the model sees. （モデルに見せるツール説明を上書きする） */
  description?: string;
  /** Filled in when the model omits them. （モデルが省略したときに補完される引数） */
  defaultArguments?: Record<string, unknown>;
  /** Harness-injected arguments, hidden from the model's schema; a model
   * call that passes any of these keys explicitly is a parameter error.
   * （ハーネスが注入する引数で、モデルに見せるスキーマからは隠される。モデル呼び出しが
   * これらのキーを明示的に渡した場合はパラメータエラーになる。） */
  lockedArguments?: Record<string, unknown>;
  /** Narrowing-only projection over the tool's native schema. （ツール本来のスキーマを「狭める方向のみ」に射影したスキーマ） */
  parameterSchema?: Record<string, unknown>;
  /** Artifact behavior for model-origin calls (Stage B). （モデル起点の呼び出しにおける成果物の扱い（Stage B）） */
  output?: Record<string, unknown>;
}

/** Raw shape of one `omni.processing.policyTools.<toolName>` entry. （`omni.processing.policyTools.<toolName>` エントリ 1 件の生の形） */
export interface OmniPolicyToolSettings {
  /** Tool-level settings validated against the descriptor's settingsSchema. （ディスクリプタの settingsSchema で検証されるツール単位の設定） */
  settings?: Record<string, unknown>;
  /** Per-tool runtime limits (timeoutMs). （ツールごとの実行時制限（timeoutMs）） */
  runtime?: Record<string, unknown>;
  /** Model-callability gate and argument projection. （モデルから呼べるかのゲートと引数の射影） */
  modelAccess?: OmniPolicyToolModelAccessSettings;
}

/** Raw `omni.processing.policyTools` map as loaded from settings. Values
 * may be null (scope-merge tombstones) or malformed — readers must treat
 * anything non-conforming as absent (fail closed).
 * （settings から読み込んだ生の `omni.processing.policyTools` マップ。値は null
 * （スコープマージ時の削除マーカー＝tombstone）や不正な形の場合がある — 読み取り側は
 * 規約に合わないものを「存在しない」として扱うこと（フェイルクローズ）。） */
export type OmniPolicyToolsSettings = Record<
  string,
  OmniPolicyToolSettings | null
>;

/** Structural "is a plain JSON object" check shared by every omni policy
 * reader of raw settings input (which may be null tombstones, arrays, or
 * scalars — all of which must read as "absent", never throw).
 * （「プレーンな JSON オブジェクトか」を構造的に判定する関数。生の settings 入力を読む
 * omni ポリシーのすべての読み取り処理で共有する（入力は null の tombstone、配列、
 * スカラーのこともあり、それらはすべて例外を投げず「存在しない」と読む必要がある）。）
 * 【補足】戻り値型 `value is Record<...>` は型ガード（type predicate）。true を返した
 * 分岐では呼び出し側で value の型が Record に絞り込まれる。Java の instanceof パターンに近い。 */
export const isPlainRecord = (
  value: unknown,
): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Minimal structural view of Config used by omni policy tools and the
 * modelAccess projection. Optional so partial/stub configs (tests,
 * embedders) fall back to defaults / fail closed.
 * （omni ポリシーツールと modelAccess 射影が使う、Config の最小限の構造的ビュー。
 * 部分的/スタブの設定（テスト、組み込み先）では既定値に戻る / フェイルクローズになるよう
 * オプショナルにしている。） */
export interface MediaPolicyToolConfigView {
  getOmniPolicyToolsSettings?: () => OmniPolicyToolsSettings | undefined;
}
