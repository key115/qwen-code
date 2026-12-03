/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フォーク（forked agent）が親リクエストと同じプロンプトキャッシュを
// 再利用できるよう、親リクエストの「キャッシュに影響する要素」をまとめて保存するスナップショット型
// CacheSafeQuerySnapshot と、親リクエストの識別情報を取る captureParentRequestIdentity() を定義する。
// 主な利用元: packages/harness/core/src/event-bus/llm/request-preparation.ts（スナップショット作成）、
// agents/subagent-fork-context.ts・agents/run-subagent.ts（フォーク側で再利用）。
// 【補足】プロンプトキャッシュ（prompt cache）は、プロバイダー側が「前回と同じ先頭部分」の計算結果を
// 再利用する仕組み。モデル・システムプロンプト・ツール定義・メッセージ先頭が 1 文字でも違うと
// キャッシュが効かず、コストと遅延が増える。
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { Config } from '../config/config.js';
import type { BusinessInfo } from '../qoder/business-info.js';

import type {
  ModelStreamMessage,
  ModelStreamTool,
} from '../provider/modelStreamRequest.js';
import type { Message } from '../protocol/transcript/message.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type { ReasoningEffortLevel } from '../config/model-values.js';
import type { LlmGenerationConfig } from '../config/generation-config.js';
import type { FileStateCache } from '../utils/fileStateCache.js';
import type { SystemPrompt } from '../prompts/types.js';

/** Bind the foreground request to the account, model setting and permission mode
 * that produced it. A host may change any of them while inference is pending.
 *
 * 日本語
 * フォアグラウンドのリクエストを、それを生んだアカウント・モデル設定・権限モード（permission mode）に
 * 紐付けて記録する。推論の待ち時間中にホストがこれらのどれかを変更することがあるため。
 * 【補足】request-preparation.ts から呼ばれ、結果は completedTurn.requestIdentity に入る。
 * 後でフォークを起動するときに「親のときと同じ条件か」を照合する材料になる。
 * 戻り値の型は明示されておらず、TypeScript が return 文から推論する（ReturnType<typeof ...> で参照される）。 */
export function captureParentRequestIdentity(config: Config | undefined) {
  try {
    if (!config) return undefined;
    return {
      model: config.getModel(),
      identity: config.getModelRequestIdentity(),
      permission: config.getPermissionMode(),
    };
  } catch {
    // This optional checkpoint may never interrupt a foreground request.
    // この記録は任意のチェックポイントにすぎず、フォアグラウンドのリクエストを中断させてはならない。
    // 【補足】そのため例外は握りつぶし、undefined（記録なし）として扱う。
    return undefined;
  }
}

/**
 * Cache-safe parent request snapshot for streaming and post-turn forked agents.
 *
 * Forked features, such as Agent tools and SDK prompt suggestions, must reuse the
 * same model, system prompt, tool schema list, reasoning settings, and message
 * prefix as the parent request. Otherwise the provider prompt cache cannot be
 * shared with the parent turn.
 *
 * 日本語
 * ストリーミング中、およびターン終了後に起動するフォークエージェント向けの、
 * キャッシュを壊さない（cache-safe）親リクエストのスナップショット。
 *
 * Agent ツールや SDK のプロンプト提案（prompt suggestion）のようなフォーク機能は、
 * 親リクエストと同じモデル・システムプロンプト・ツールスキーマ一覧・推論設定・メッセージの先頭部分を
 * 再利用しなければならない。そうしないとプロバイダーのプロンプトキャッシュを親ターンと共有できない。
 */
export interface CacheSafeQuerySnapshot {
  /** Only set on a completed end-turn checkpoint, never on the pre-stream prefix. （ターンが完了した時点のチェックポイントでのみ設定され、ストリーム開始前の先頭部分では設定されない） */
  completedTurn?: {
    sessionId: string;
    sourceSessionId?: string;
    promptId: string;
    requestSetId: string;
    /** Routing labels of the foreground request; forks reuse its default too. （フォアグラウンドリクエストのルーティング用ラベル。フォークもこの既定値を引き継ぐ） */
    taskRouting?: {
      readonly taskId?: string;
      readonly policyTaskId?: string;
    };
    workdirs?: readonly string[];
    customContext?: Readonly<Record<string, string>>;
    businessInfo?: Readonly<BusinessInfo>;
    requestIdentity?: ReturnType<typeof captureParentRequestIdentity>;
    /** @deprecated Use requestIdentity. （非推奨。requestIdentity を使うこと） */
    predictionIdentity?: ReturnType<typeof captureParentRequestIdentity>;
  };
  /** Complete selection; the remaining scalar fields project request/cache settings. （完全なモデル選択結果。以下の個別フィールドは、そこからリクエスト／キャッシュ設定を取り出した写し） */
  modelResolution: ModelSelection;
  /** Read baselines captured with the request, before streaming tools run. （ストリーミング中のツールが動く前に、リクエストと同時に記録したファイル読み取り状態の基準） */
  fileReadState?: FileStateCache;
  systemPrompt?: SystemPrompt;
  /**
   * Exact ephemeral runtime messages prepended to the parent request before
   * API projection. Manual forks reuse these instead of rebuilding context
   * from mutable Config state.
   *
   * 日本語
   * API 形式へ変換（projection）する前に、親リクエストの先頭へ付け足された一時的な実行時メッセージ
   * そのもの。手動フォークは、変更されうる Config の状態からコンテキストを組み立て直す代わりにこれを再利用する。
   */
  requestPrefixMessages?: readonly Message[];
  forkContextMessages: readonly ModelStreamMessage[];
  /** Structured environment and session context in that exact projected prefix. （その変換済み先頭部分に含まれる、環境・セッションの構造化コンテキスト） */
  contextAttachmentMessages?: readonly Message[];
  model: string;
  toolSchemas: ModelStreamTool[];
  maxOutputTokens?: number;
  thinkingBudget?: number;
  reasoningEffort?: ReasoningEffortLevel;
  generation?: LlmGenerationConfig;
  contextWindow?: number;
  /** 选择未变时展示实际请求窗口，不能让目录默认值覆盖宿主的单次请求配置。 （モデル選択が変わっていない間は実際のリクエストで使ったコンテキストウィンドウを表示する。カタログの既定値でホストが指定した単発リクエスト設定を上書きしてはならない） */
  contextWindowSelection?: {
    revision: number;
    contextWindow: number;
  };
  lastAssistantUsage?: NonNullableUsage;
}
