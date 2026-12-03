/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { ModelProviderManager } from '../provider/impl/modelProviderManager.js';
import type { ModelStreamTool } from '../provider/modelStreamRequest.js';
import type { ModelPolicyLabels } from '../core/model-policy.js';

import type { Config } from '../config/config.js';
import type { ChatCompressionInfo } from '../core/turn-events.js';
import type { Message } from './message-types.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import type { CompressionTrigger, CompressionUsagePayload } from '../utils/events.js';
import type { SystemPrompt } from '../prompts/types.js';
import { PreCompactTrigger } from '../hooks/types.js';
import type { ForkedAgentCompletion } from '../core/forkedAgent.js';


// 【補足】このファイルの役割: 会話履歴圧縮（compaction＝長くなった会話を要約してコンテキストウィンドウに収める処理）
// のパイプライン（compression-v2）全体で共有する型と、小さな変換関数をまとめる。
// 中心となる型は CompressionPipelineInput（パイプラインへの入力）、CompressionStageContext（各ステージに渡す文脈）、
// CompressionPipelineResult（出力）。主な利用元: compression-v2/pipeline.ts、auto-compact.ts、fork-compact.ts、
// cleanup.ts、state-store.ts、packages/harness/core/src/core/compact-request-resolver.ts。
// 処理全体の流れは compression-v2/AGENTS.md を参照。

// 【補足】`export type { X }` は型だけを再エクスポートする構文。実行時の JS には何も出力されない
// （tsconfig の verbatimModuleSyntax 下で型と値を区別するため）。
export type { CompressionTrigger };
export type { CompressionRequestModel } from '../core/compact-request-resolver.js';

/** Snapshot of the model and token values used by an automatic threshold check. （自動圧縮のしきい値判定に使われたモデルとトークン値のスナップショット） */
// 【補足】base_threshold_tokens: 本来のしきい値、qcs_cap_tokens: リモート設定（QCS）による上限（無ければ null）、
// evaluated_tokens: 判定に使った現在のトークン数。可観測性（ログ・計測）用。フィールド名はイベント送信形式に合わせて snake_case。
export interface AutoCompactPolicyObservation {
  model: string;
  base_threshold_tokens: number;
  qcs_cap_tokens: number | null;
  evaluated_tokens: number;
}

/**
 * Map a compression trigger onto the PreCompact hook trigger. Only automatic
 * compaction reports as `Auto`; manual and reactive both surface as `Manual`.
 *
 * 日本語
 * 圧縮のトリガーを PreCompact フック（圧縮前にユーザー定義処理を呼ぶ仕組み）のトリガーに対応付ける。
 * 自動圧縮だけが `Auto` になり、手動（/compact）とリアクティブ（プロンプト長超過エラー後の回復圧縮）は
 * どちらも `Manual` として通知される。
 * 【補足】呼び出し元: compression-v2/pipeline.ts、auto-compact.ts。
 */
export function toPreCompactTrigger(
  trigger: CompressionTrigger,
): PreCompactTrigger {
  return trigger === 'auto' ? PreCompactTrigger.Auto : PreCompactTrigger.Manual;
}

/**
 * Map a compression trigger onto the two-valued transcript boundary metadata.
 * The persisted schema distinguishes only automatic and manual compaction, so
 * reactive recovery keeps the existing manual wire representation while
 * progress events retain the richer `reactive` value.
 *
 * 日本語
 * 圧縮のトリガーを、トランスクリプト（会話記録）の境界メタデータ用の 2 値に対応付ける。
 * 永続化スキーマは自動と手動の圧縮しか区別しないので、リアクティブな回復は既存の manual の表現のまま保存し、
 * 進捗イベントの方ではより詳しい `reactive` の値を保持する。
 * 【補足】呼び出し元: compression-v2/fork-compact.ts。
 */
export function toCompactMetadataTrigger(
  trigger: CompressionTrigger,
): 'manual' | 'auto' {
  return trigger === 'auto' ? 'auto' : 'manual';
}

// 【補足】圧縮対象がメインエージェントの会話か、サブエージェントの会話か。
export type CompressionPipelineTarget = 'main' | 'subagent';

// 【補足】圧縮（要約）に使うモデルがどこから決まったかの診断用ラベル。
// 例: 'current' は現在のモデル、'explicit' は明示指定、'sdk-policy' は SDK のポリシー、'fixed' は固定設定。
// 値の決定は packages/harness/core/src/core/compact-request-resolver.ts が行う。
export type CompactModelSource =
  | 'current'
  | 'explicit'
  | 'custom_provider'
  | 'sdk-policy'
  | 'fixed';

// ---------------------------------------------------------------------------
// Partial compact options
// 部分圧縮のオプション
// ---------------------------------------------------------------------------

/**
 * Controls which portion of the working history is summarized.
 *
 * - `up_to`  : Summarize messages[0..pivotIndex], keep messages[pivotIndex..]
 *              verbatim after the summary. Good for "compress the early
 *              exploration phase, keep recent work intact."
 * - `from`   : Keep messages[0..pivotIndex] verbatim, summarize
 *              messages[pivotIndex..]. Rarely needed; provided for symmetry.
 *
 * `pivotIndex` is an index into `CompressionStageContext.workingHistory`.
 *
 * 日本語
 * 作業中の履歴（working history）のどの部分を要約するかを制御する。
 *
 * - `up_to`  : messages[0..pivotIndex] を要約し、messages[pivotIndex..] は要約の後にそのまま残す。
 *              「初期の探索フェーズは圧縮し、最近の作業はそのまま残す」場合に向く。
 * - `from`   : messages[0..pivotIndex] をそのまま残し、messages[pivotIndex..] を要約する。
 *              必要になることはまれで、対称性のために用意している。
 *
 * `pivotIndex` は `CompressionStageContext.workingHistory` に対するインデックス。
 */
export interface PartialCompactOptions {
  direction: 'up_to' | 'from';
  /**
   * Split point in `workingHistory`.  Messages on the summarized side of
   * this index are fed to the fork; the verbatim side is preserved as-is.
   *
   * 日本語
   * `workingHistory` 内の分割点。このインデックスの要約側のメッセージはフォーク（要約用に分岐した
   * エージェント呼び出し）に渡され、そのまま残す側は変更されない。
   */
  pivotIndex: number;
}

// 【補足】履歴中の「直近の圧縮境界」の位置情報（compression-v2/boundary.ts の findCompressionBoundary() が作る）。
// - startIndex: 圧縮対象の範囲が始まる履歴上の位置（マーカーの直後。マーカーが無ければ 0）
// - prefixContents: 境界マーカーまで（マーカー自身を含む。前回の要約がここに入る）
// - contents: マーカー直後からの、今回の圧縮で扱う部分
// - source: 境界が履歴の先頭（'initial_history'）か、過去の圧縮マーカー（'compact_boundary'）か
export interface CompressionBoundary {
  startIndex: number;
  prefixContents: readonly Message[];
  contents: readonly Message[];
  source: 'initial_history' | 'compact_boundary';
}

// 【補足】圧縮ラウンドをまたいで永続化される状態（compression-v2/state-store.ts が保存・復元する）。
// tool-result-budget.ts が使う:
// - replacementDecisions: tool_use_id → 置き換え後のプレースホルダー文字列（切り詰め済みのツール結果）
// - seenFunctionResponseIds: 予算評価済みのツール結果 ID（切り詰めなかったものも含む）
export interface CompressionPipelinePersistedState {
  replacementDecisions: Record<string, string>;
  seenFunctionResponseIds: string[];
}

/**
 * Failure vocabulary emitted by compaction model-request classification and
 * consumed by the auto-compact breaker policy. Single source of truth: the
 * producer (`classifyCompactionRequestError`) and the consumer (`cleanup.ts`)
 * both type against this union, so renaming or adding a reason is a compile
 * error at every site rather than a silently mis-classified breaker strike.
 *
 * 日本語
 * 圧縮用モデルリクエストのエラー分類が出力し、自動圧縮のブレーカー（circuit breaker＝連続失敗時に
 * 自動圧縮を止める仕組み）方針が消費する失敗理由の語彙。唯一の正（single source of truth）として、
 * 生成側（`classifyCompactionRequestError`）と消費側（`cleanup.ts`）の両方がこのユニオン型に対して型付けされる。
 * そのため理由の名前変更や追加はすべての箇所でコンパイルエラーになり、ブレーカーのカウントが
 * 黙って誤分類されることがない。
 */
export type CompactionFailureReason =
  | 'provider_error'
  | 'provider_access'
  | 'cancelled'
  | 'empty_summary'
  | 'reasoning_only'
  | 'media_too_large'
  | 'prompt_too_long'
  | 'quota_exhausted'
  | 'auth_error'
  | 'model_queued'
  | 'rate_limited'
  | 'server_error'
  | 'network_error'
  | 'local_error';

// 【補足】要約モデルの応答から要約部分をどう取り出せたかの分類（fork-compact.ts が `summary_parse_${mode}` で作る）。
// paired: <summary>...</summary> が揃っていた、open_only / close_only: 開始/終了タグの片方だけ、plain: タグ無しの素のテキスト。
export type SummaryParseReason =
  | 'summary_parse_paired'
  | 'summary_parse_open_only'
  | 'summary_parse_close_only'
  | 'summary_parse_plain';

/**
 * Reasons that block auto-compact for the remainder of the query (retrying the
 * model request cannot repair them), rather than consuming a retry strike.
 *
 * 日本語
 * リトライの失敗回数を消費するのではなく、そのクエリの残りの間は自動圧縮を止める理由
 * （モデルリクエストを再試行しても直らないもの: クォータ枯渇・認証エラー・ローカルエラー）。
 * 【補足】Extract<U, X> はユニオン型 U から X に該当するメンバーだけを取り出す型ユーティリティ。
 */
export type BlockingCompactionFailureReason = Extract<
  CompactionFailureReason,
  'quota_exhausted' | 'auth_error' | 'local_error'
>;

/**
 * Runtime membership table for {@link BlockingCompactionFailureReason}. Typed as
 * an exhaustive `Record` so adding a blocking reason to the union above is a
 * compile error here until it is listed — the breaker can never silently
 * mis-count a new blocking reason as a retry strike.
 *
 * 日本語
 * {@link BlockingCompactionFailureReason} の実行時の所属判定表。網羅的な `Record` として型付けしているので、
 * 上のユニオン型に停止理由を追加すると、ここに列挙するまでコンパイルエラーになる。
 * これにより、ブレーカーが新しい停止理由を誤ってリトライ失敗として数えることはない。
 * 【補足】型（コンパイル時にしか存在しない）から実行時の判定を作るための定番パターン。
 */
const BLOCKING_COMPACTION_FAILURE_REASONS: Record<
  BlockingCompactionFailureReason,
  true
> = {
  quota_exhausted: true,
  auth_error: true,
  local_error: true,
};

// 【補足】任意の文字列が「自動圧縮を止める理由」かを判定する型ガード。呼び出し元: compression-v2/cleanup.ts。
export function isBlockingCompactionFailureReason(
  reason: string | undefined,
): reason is BlockingCompactionFailureReason {
  return (
    reason !== undefined &&
    Object.hasOwn(BLOCKING_COMPACTION_FAILURE_REASONS, reason)
  );
}

/**
 * Query-scoped auto-compact circuit state.
 *
 * This state deliberately lives outside {@link CompressionPipelinePersistedState}:
 * the breaker protects repeated attempts inside one user query, not future turns
 * or resumed sessions.
 *
 * 日本語
 * クエリ単位の自動圧縮サーキット（遮断器）の状態。
 *
 * この状態は意図的に {@link CompressionPipelinePersistedState} の外に置いている。
 * ブレーカーが守るのは 1 つのユーザークエリ内での繰り返しの試行であって、今後のターンや
 * 再開（resume）したセッションではないため。
 * 【補足】consecutiveFailures: 連続失敗回数、lastFailureReason: 直近の失敗理由、
 * blockedReason: 設定されていれば、このクエリの残りでは自動圧縮を試みない理由。
 */
export interface AutoCompactTrackingState {
  consecutiveFailures: number;
  lastFailureReason?: string;
  blockedReason?: BlockingCompactionFailureReason;
}

// 【補足】クエリ開始時の初期状態を作る。呼び出し元: core/query-runtime-state.ts、compression-v2/pipeline.ts。
export function createAutoCompactTrackingState(): AutoCompactTrackingState {
  return { consecutiveFailures: 0 };
}

// 【補足】圧縮用モデル選択の結果（選択内容・ポリシーラベル・選択元）。resolveCompactSelection アダプターの戻り値。
export interface CompactSelectionResult {
  selection: ModelSelection;
  policyLabels?: ModelPolicyLabels;
  source?: CompactModelSource;
}

// 【補足】圧縮パイプライン（CompressionPipeline.compress()）への入力。メインエージェント・サブエージェント共通。
// 履歴とトークン数、モデル選択、フォーク（要約用の分岐リクエスト）でプロンプトキャッシュを再利用するための
// 親リクエスト情報（systemPrompt / tools / requestPrefixMessages）、各種コールバック、識別子類を持つ。
// `?:` の付いたプロパティは省略可能（Java でいう null 許容フィールドに近いが、キー自体が無くてもよい）。
export interface CompressionPipelineInput {
  modelResolution: ModelSelection;
  /** Session-owned provider manager; borrowed without changing its lifecycle. （セッションが所有するプロバイダーマネージャー。ライフサイクルを変えずに借用する） */
  modelProviderManager: ModelProviderManager;
  /** One compact selection shared by hooks, the summary and request retries. （フック・要約・リクエストのリトライで共有される単一の圧縮用モデル選択） */
  compactModelSelection?: Promise<ModelSelection>;
  // 【補足】圧縮用モデルが決まったときに呼ばれるコールバック（UI 表示や計測用）。
  onCompactModelSelected?: (
    resolution: ModelSelection,
    source?: CompactModelSource,
  ) => void;
  /** Lazy session-policy adapter; returns the Provider's final selection. （遅延評価されるセッションポリシーのアダプター。プロバイダーの最終的な選択を返す） */
  resolveCompactSelection?: () => Promise<CompactSelectionResult>;
  compactModelSource?: CompactModelSource;
  policyLabels?: ModelPolicyLabels;
  /** Full conversation history (Anthropic format). （会話履歴の全体。Anthropic の形式） */
  history: readonly Message[];
  /**
   * Exact ephemeral runtime messages prepended to the parent provider request.
   * Compression forks normalize this prefix together with their selected
   * history so prompt-cache identity does not depend on mutable Config state.
   *
   * 日本語
   * 親のプロバイダーリクエストの先頭に付加された、一時的なランタイムメッセージそのもの。
   * 圧縮フォークはこのプレフィックスを選択した履歴と一緒に正規化するので、プロンプトキャッシュの
   * 同一性が変更可能な Config の状態に依存しない。
   */
  requestPrefixMessages: readonly Message[];
  /** Estimated token count of the current prompt. （現在のプロンプトの推定トークン数） */
  promptTokenCount: number;
  /**
   * How `promptTokenCount` was derived. Logged by the auto-compact stage so a
   * systematically low threshold number is diagnosable from the run log:
   * - `usage`          — anchored on server-reported usage (most accurate)
   * - `staged-estimate`— re-estimated after tool-result budget
   * - `estimate`       — no usage anchor available, pure local estimation
   *
   * 日本語
   * `promptTokenCount` をどう求めたか。自動圧縮ステージがログに出すので、しきい値判定の数値が
   * 系統的に低い場合に実行ログから診断できる:
   * - `usage`          — サーバーが報告した使用量（usage）を基準にしたもの（最も正確）
   * - `staged-estimate`— ツール結果予算の適用後に再推定したもの
   * - `estimate`       — 基準となる使用量が無く、純粋にローカルで推定したもの
   */
  promptTokenSource?: 'usage' | 'staged-estimate' | 'estimate';
  /** Exact parent system prompt content used to preserve fork cache identity. （フォークのキャッシュ同一性を保つために使う、親のシステムプロンプトの内容そのもの） */
  systemPrompt?: SystemPrompt;
  /** Opaque SDK context inherited by compact model requests for this query. （このクエリの圧縮用モデルリクエストに引き継がれる、中身を解釈しない SDK コンテキスト） */
  customContext?: Readonly<Record<string, string>>;
  /** Tool schemas (for fork context). （ツールのスキーマ。フォークのコンテキスト用） */
  tools?: readonly ModelStreamTool[];
  promptId: string;
  // 【補足】force: しきい値に関係なく圧縮する（手動・リアクティブ圧縮で true）。trigger: 圧縮のきっかけ。
  force: boolean;
  trigger: CompressionTrigger;
  autoCompactTracking: AutoCompactTrackingState;
  /** Observes the exact threshold already used by the auto-compact stage. （自動圧縮ステージが実際に使ったしきい値を観測する） */
  onAutoCompactThresholdResolved?: (threshold: number) => void;
  onAutoCompactPolicyResolved?: (
    policy: AutoCompactPolicyObservation,
    threshold: number,
  ) => void;
  /** Forwarded unchanged to the forked request runner. （フォークしたリクエストの実行器へそのまま渡される） */
  onCompactRequestCompleted?: (completion: ForkedAgentCompletion) => void;
  onCompactUsage?: (usage: CompressionUsagePayload) => void;
  config: Config;
  // 【補足】中断シグナル（AbortSignal）。ユーザーのキャンセル等で圧縮処理を打ち切るために使う。
  abortSignal?: AbortSignal;
  target: CompressionPipelineTarget;
  /** Root conversation session ID forwarded to every forked model request. （すべてのフォークしたモデルリクエストに渡される、大元の会話セッション ID） */
  rootSessionId: string;
  /** Compression state/storage scope; may be a subagent prompt ID. （圧縮状態・保存のスコープ。サブエージェントのプロンプト ID の場合もある） */
  sessionScopeId: string;
  /** Agent ID for subagent compression contexts; undefined for the main agent. （サブエージェント圧縮時のエージェント ID。メインエージェントでは undefined） */
  agentId?: string;
  /**
   * User-provided text from a manual `/compact <text>` invocation. Forwarded
   * to PreCompact hooks as `custom_instructions`. Undefined / absent on auto
   * compaction; the hook payload then carries an empty string per spec.
   *
   * 日本語
   * 手動の `/compact <text>` 呼び出しでユーザーが与えたテキスト。PreCompact フックに
   * `custom_instructions` として渡される。自動圧縮では undefined / 存在せず、その場合フックの
   * ペイロードには仕様どおり空文字列が入る。
   */
  customInstructions?: string;
  /**
   * Absolute path to the session's JSONL transcript file.
   * Injected into the compact summary message so the model can reference
   * pre-compaction details (exact code, error messages, tool outputs).
   *
   * 日本語
   * セッションの JSONL トランスクリプトファイルの絶対パス。
   * 圧縮後の要約メッセージに埋め込まれ、モデルが圧縮前の詳細（正確なコード、エラーメッセージ、
   * ツール出力）を参照できるようにする。
   */
  transcriptPath?: string;
  /**
   * Parent agent's requestSetId for subagent/forked-agent request grouping.
   * Explicitly threaded to avoid AsyncLocalStorage boundary issues.
   *
   * 日本語
   * サブエージェント/フォークしたエージェントのリクエストをグループ化するための、親エージェントの requestSetId。
   * AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ Node.js の仕組み。Java の ThreadLocal に近い）の
   * 境界問題を避けるため、明示的に受け渡している。
   */
  parentRequestSetId?: string;
  /**
   * Parent agent's BusinessInfo for lifecycle inheritance.
   * Explicitly threaded so forked agents inside the pipeline inherit it.
   *
   * 日本語
   * ライフサイクルを引き継ぐための、親エージェントの BusinessInfo。
   * パイプライン内のフォークしたエージェントがそれを引き継げるよう、明示的に受け渡している。
   */
  parentBusinessInfo?: Readonly<BusinessInfo>;
}

// 【補足】パイプラインの各ステージ（ツール結果予算 → 自動圧縮 → フォーク要約）に渡される共有の文脈。
// fullHistory は履歴全体、workingHistory は直近の圧縮境界以降で今回処理する部分。
export interface CompressionStageContext {
  input: CompressionPipelineInput;
  state: CompressionPipelinePersistedState;
  boundary: CompressionBoundary;
  fullHistory: readonly Message[];
  workingHistory: readonly Message[];
}

// 【補足】パイプラインの出力。newHistory が null なら履歴は変更なし（呼び出し側は元の履歴を使い続ける）。
export interface CompressionPipelineResult {
  newHistory: Message[] | null;
  info: ChatCompressionInfo;
  /**
   * Canonical summary text produced by the fork compactor. Forwarded to PostCompact hooks as `compact_summary`.
   * Populated only when `info.compressionStatus === COMPRESSED`.
   *
   * 日本語
   * フォーク圧縮器が生成した正規の要約テキスト。PostCompact フックに `compact_summary` として渡される。
   * `info.compressionStatus === COMPRESSED` のときだけ設定される。
   */
  compactSummary?: string;
  /** Internal response-shape classification reported through failure_reason. （failure_reason を通じて報告される、応答の形の内部分類） */
  summaryParseReason?: SummaryParseReason;
  /** Internal model identifier to resolve for Pre/PostCompact hook payloads. （Pre/PostCompact フックのペイロード用に解決する内部モデル識別子） */
  hookModel?: string;
}
