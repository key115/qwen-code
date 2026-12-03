/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: harness のモデル層における「モデル」と「推論設定」の中核型定義。
// - Model: 1 つのモデルの不変な説明（能力・上限・既定の推論パラメータ）。
// - ModelConfig: 選択時に確定する推論設定（reasoning / context / sampling）。
// プロバイダー（ModelProvider、provider/modelProvider.ts）がカタログとして Model を返し、
// 選択器（ModelSelector、model/modelSelector.ts）が Model + ModelConfig の組（ModelSelection）を作る。
// 設定の合成・補正ロジックは model/modelConfig.ts にある。
// interface はすべて readonly（Java の final フィールド相当で、コンパイル時のみ書き換えを禁止する）。

// 【補足】推論強度（reasoning effort）の段階。TypeScript の文字列リテラルのユニオン型で、
// Java の enum に近いが実体はただの文字列。'none' は「思考を明示的に無効化」を意味する。
export type ReasoningEffortLevel =
  | 'none'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

/**
 * Immutable description of one model.
 *
 * All model-intrinsic capabilities and limits have this single authority. It
 * deliberately carries no provider runtime state.
 *
 * NOTE: credential-free is NOT part of this contract. Direct-connection entries carry
 * their connection material (api key, url) directly on the model object, so
 * any consumer that serializes a Model for logs, catalogs, or remote
 * projections must strip `connection` itself when it must not leak secrets.
 * Endpoint capabilities themselves live on the provider config.
 *
 * 日本語
 * 1 つのモデルを表す不変（immutable）な記述。
 *
 * モデル固有の能力と上限はすべてこの型が唯一の正（single authority）となる。
 * プロバイダーの実行時状態は意図的に持たせていない。
 *
 * 注意: 「認証情報を含まない（credential-free）」ことはこの契約に含まれない。
 * 直接接続のエントリは接続情報（API キー、URL）をモデルオブジェクト上に直接持つため、
 * Model をログ・カタログ・リモート向けの投影にシリアライズする利用側は、
 * 秘密情報を漏らしてはならない場合、自分で `connection` を取り除く必要がある。
 * エンドポイントの能力自体はプロバイダー設定側にある。
 *
 * 【注意: 実装との差異】この JSDoc は Model の説明だが、直後の ModelConfig の上に置かれている
 * （Model 本体はファイル後半）。また現在の Model 型には `connection` フィールドが宣言されていない。
 */
/**
 * 一次选模的推理配置：select 产出（已合并、已按模型能力裁剪），inference
 * 原样消费，下游不得改写。也用作 select 入参的配置意图与按模型存储的偏好。
 *
 * 日本語（上の中国語コメントの訳）
 * 1 回のモデル選択における推論設定。select が生成し（マージ済み・モデル能力に合わせて補正済み）、
 * 推論（inference）側はそのまま使う。下流で書き換えてはならない。
 * select の入力としての「設定の意図」や、モデルごとに保存されるユーザー設定（preferences）
 * としても同じ型を使う。
 */
export interface ModelConfig {
  /** 思考：强度、模式、历史思考回放。 （思考: 強度・モード・過去の思考内容の再送） */
  readonly reasoning?: ModelReasoningConfig;

  // 【補足】コンテキスト関連（入力ウィンドウ幅・出力トークン上限）。
  readonly context?: ModelContextConfig;
  /** 采样参数；缺省由服务端默认。 （サンプリングパラメータ。未指定ならサーバー側の既定値） */
  readonly sampling?: ModelSamplingConfig;
}

export interface ModelReasoningConfig {
  readonly effort?: ReasoningEffortLevel;
  /** 思考模式；缺省按模型原生行为。 （思考モード。未指定ならモデル本来の挙動） */
  readonly thinking?: ModelThinkingConfig;
  /** 后续轮次是否回放历史思考；缺省由服务端决定。 （後続ターンで過去の思考内容を再送するか。未指定ならサーバー判断） */
  readonly preserve?: boolean;
}

export interface ModelContextConfig {
  /** 上下文窗口档位（输入侧上限）。 （コンテキストウィンドウの段階値＝入力側の上限） */
  readonly contextWindow?: number;
  /** 单次输出 token 上限。 （1 回の応答の出力トークン上限） */
  readonly maxOutputTokens?: number;
}

export interface ModelSamplingConfig {
  readonly temperature?: number;
  /** 采样核分布截断。 （nucleus sampling の累積確率しきい値） */
  readonly topP?: number;
  /** 每步候选 token 数。 （各ステップで候補にするトークン数） */
  readonly topK?: number;
  readonly stop?: readonly string[];
}

/** 思考模式：自适应、指定预算开启或显式关闭；预算为正整数。 （思考モード: 自動調整 / 予算指定で有効 / 明示的に無効。予算は正の整数） */
// 【補足】type フィールドで種類を見分ける「判別可能なユニオン（discriminated union）」。
// Java の sealed interface + record に近く、`if (t.type === 'enabled')` の後では
// budgetTokens に型安全にアクセスできる。
export type ModelThinkingConfig =
  | { readonly type: 'adaptive' }
  | { readonly type: 'enabled'; readonly budgetTokens: number }
  | { readonly type: 'disabled' };

// 【補足】モデル 1 件の不変な記述（上の英語 JSDoc の内容はこの型についてのもの）。
// key はプロバイダー内でモデルを一意に識別する ID、source は所属プロバイダーの ID。
export interface Model {
  /** The providerId of the provider that owns and executes this model. （このモデルを所有・実行するプロバイダーの providerId） */
  readonly source: string;
  readonly key: string;
  readonly displayName: string;
  /** False when the catalog knows the model but it cannot be selected. （カタログ上は存在するが選択できない場合に false） */
  readonly enabled?: boolean;
  /** Provider-declared default for its scene; at most one listed model sets it. （プロバイダーが宣言する既定モデル。一覧中で true にできるのは最大 1 件） */
  readonly isDefault?: boolean;
  readonly capabilities: {
    readonly tools: boolean;
    readonly vision: boolean;
    readonly reasoning: {
      /** Whether the model supports reasoning, including non-configurable reasoning. （推論（思考）に対応しているか。設定不可の常時思考も含む） */
      readonly supported: boolean;
      /** Includes `none` when explicit thinking disablement is supported. （思考の明示的な無効化に対応していれば `none` を含む） */
      readonly supportedEfforts: readonly ReasoningEffortLevel[];
    };
    /** 可选上下文窗口档位，升序；单档时是事实不是选择。 （選択可能なコンテキストウィンドウの段階。昇順。1 段階だけなら選択肢ではなく単なる事実） */
    readonly contextWindows: ReadonlyArray<{
      /** 档位 token 容量，也是运行时生效值。 （段階のトークン容量。実行時に実際に使われる値でもある） */
      tokens: number;
      /** 展示名（如 "200K"）；缺省由 UI 自行格式化。 （表示名（例 "200K"）。未指定なら UI 側で整形） */
      label?: string;
    }>;
  };
  readonly limits: {
    readonly maxContextTokens: number;
    readonly maxOutputTokens?: number;
  };
  /**
   * Provider/catalog-pinned default inference parameters, used when the user
   * has not explicitly picked an effort level or context window. Absent when
   * the source exposes no defaults.
   *
   * 日本語
   * プロバイダー／カタログが固定した既定の推論パラメータ。ユーザーが推論強度や
   * コンテキストウィンドウを明示的に選んでいないときに使われる。
   * 提供元が既定値を公開していなければ存在しない。
   * 【補足】modelConfig.ts の resolveSelectedModelConfig() が「ユーザー設定 → この既定値 → 能力からの既定」の順で参照する。
   */
  readonly defaultModelConfig?: ModelConfig;
}
