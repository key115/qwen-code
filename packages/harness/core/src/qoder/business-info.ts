/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BRAND_EVENT_NAMESPACE,
  ENV_BUSINESS_SUB_TASK,
} from '../config/brand.js';

// ---------------------------------------------------------------------------
// BusinessInfo — 业务信息，用于计费追踪（对齐 Go CLI BusinessInfo struct）
// ---------------------------------------------------------------------------
// BusinessInfo — 業務情報。課金の追跡に使う（Go 版 CLI の BusinessInfo 構造体に合わせている）
//
// 【補足】このファイルの役割: LLM 呼び出しなどの「業務（business）」を課金・利用量の計上単位として識別する
// BusinessInfo 型と、その定数・ヘルパー関数を定義する。
// BusinessInfo は推論リクエストの metadata（qoder/api/client/impl/inference/request.ts の business_id 等）として送られ、
// 終了時には business-finish.ts の reportBusinessFinish() で報告される。
// フィールド名が snake_case なのは、Go 版 CLI やサーバー側の JSON 形式に合わせているため。

/** 一级子产品 （第 1 階層のサブプロダクト） */
// 【補足】`'cli' | string` は実質 string と同じ型だが、既知の値をドキュメントとして示すためにこう書いている。
export type BusinessProduct =
  | 'cli' // 独立 CLI （単体の CLI）
  | string; // 预留扩展 （将来の拡張用）

/** 二级业务类型 （第 2 階層の業務種別） */
export type BusinessType =
  | 'agent' // Agent 对话 （エージェントとの対話）
  | string; // 预留扩展 （将来の拡張用）

/** 阶段 （段階） */
export type BusinessStage =
  | 'init' // 初始化阶段 （初期化段階）
  | 'start' // 已开始 （開始済み）
  | 'processing' // 执行中 （実行中）
  | 'complete' // 正常结束 （正常終了）
  | 'abort' // 用户取消 （ユーザーによる取り消し）
  | 'error' // 错误终止 （エラーで終了）
  | string; // 预留扩展 （将来の拡張用）

/** 产品常量 （プロダクトの定数） */
export const BusinessProductCLI: BusinessProduct = 'cli';

/** 类型常量 （業務種別の定数） */
export const BusinessTypeAgent: BusinessType = 'agent';
export const BusinessTypeCodeReview: BusinessType = 'code_review';
export const BusinessTypeText2Img: BusinessType = 'text2img';
export const BusinessTypeText2Video: BusinessType = 'text2video';

/** 阶段常量 （段階の定数） */
export const BusinessStageInit: BusinessStage = 'init';
export const BusinessStageStart: BusinessStage = 'start';
export const BusinessStageProcessing: BusinessStage = 'processing';
export const BusinessStageComplete: BusinessStage = 'complete';
export const BusinessStageAbort: BusinessStage = 'abort';
export const BusinessStageError: BusinessStage = 'error';

/**
 * 业务信息，用于计费追踪。
 * 对齐 Go CLI `BusinessInfo` struct。
 *
 * 日本語
 * 業務情報。課金の追跡に使う。Go 版 CLI の `BusinessInfo` 構造体に合わせている。
 */
export interface BusinessInfo {
  session_id?: string;
  /** 一级子产品 （第 1 階層のサブプロダクト） */
  product?: BusinessProduct;
  /** 版本号 （バージョン番号） */
  version: string;
  /** 二级业务类型 （第 2 階層の業務種別） */
  type?: BusinessType;
  /** 业务明细 id，需要在业务子项下唯一或全局唯一 （業務明細の ID。業務のサブ項目内、または全体で一意である必要がある） */
  id?: string;
  /** Business attribution model fixed at creation; unaffected by request routing. （作成時に固定される計上用のモデル。リクエストの振り分け先が変わっても影響を受けない。） */
  readonly model_key?: string;
  /** 业务明细名称（可选） （業務明細の名前。任意） */
  name?: string;
  /** 子任务标识，用于业务方按任务用途分析数据 （サブタスクの識別子。業務側がタスクの用途別にデータを分析するために使う） */
  sub_task?: string;
  /** 开始时间戳（毫秒） （開始時刻のタイムスタンプ。ミリ秒） */
  begin_at?: number;
  /** 结束时间戳（毫秒），仅在结束时填充 （終了時刻のタイムスタンプ。ミリ秒。終了時にのみ設定される） */
  end_at?: number;
  /** 阶段 （段階） */
  stage?: BusinessStage;
  /**
   * True when this BusinessInfo was synthetically created because the parent
   * context was unavailable (e.g., subagent lacking parent businessInfo).
   * AI code tracking should skip or downgrade aggregation for orphan entries.
   *
   * 日本語
   * 親コンテキストが利用できなかったため（例: 親の businessInfo を持たないサブエージェント）に
   * 合成で作られた BusinessInfo なら true。AI コード追跡では、こうした孤児（orphan）エントリの集計を
   * スキップするか、扱いを格下げするべき。
   */
  orphan?: boolean;
}

// 【補足】クエリの発生源（querySource）→ 計上用のサブタスク名 の対応表で使う定数。
// 例: セッションタイトル生成（generate_session_title）は 'title_generation' として計上される。
const BusinessSubTaskTitle = 'title_generation';
const BusinessSubTaskPromptSuggestion = 'prompt_suggestion';
const BusinessSubTaskAwareness = 'awareness_nudge';
const QuerySourceGenerateSessionTitle = 'generate_session_title';
const QuerySourcePromptSuggestion = 'prompt_suggestion';
const QuerySourceAwareness = 'awareness';

// 【補足】サブタスク名を決める。優先順位:
// 1. 既知の querySource（タイトル生成・プロンプト候補・awareness）なら固定の名前。
// 2. 呼び出し元が明示した override（前後の空白を除いて空でなければ）。
// 3. 環境変数 ENV_BUSINESS_SUB_TASK（config/brand.ts で定義）の値。
// どれも無ければ undefined。
export function resolveBusinessSubTask(
  querySource?: string,
  override?: string,
): string | undefined {
  if (querySource === QuerySourceGenerateSessionTitle) {
    return BusinessSubTaskTitle;
  }
  if (querySource === QuerySourcePromptSuggestion) {
    return BusinessSubTaskPromptSuggestion;
  }
  if (querySource === QuerySourceAwareness) {
    return BusinessSubTaskAwareness;
  }

  const overrideSubTask = override?.trim();
  if (overrideSubTask) {
    return overrideSubTask;
  }

  const envSubTask = process.env[ENV_BUSINESS_SUB_TASK];
  return envSubTask ? envSubTask : undefined;
}

// 【補足】BusinessInfo に sub_task を設定した「新しいオブジェクト」を返す（引数は変更しない）。
// サブタスクが決まらなければ、分割代入の残余（`...withoutSubTask`）で sub_task を取り除いたコピーを返す。
// `_subTask` の先頭の `_` は「使わない変数」であることを示す慣習（lint の未使用変数警告を避ける）。
// ジェネリクス `<T extends BusinessInfo>` により、BusinessInfo を拡張した型を渡しても同じ型で返る。
// 呼び出し元の例: services/sessionTitleService.ts、services/promptSuggestionService.ts、hooks/hookRunner.ts。
export function applyBusinessSubTask<T extends BusinessInfo>(
  businessInfo: T,
  querySource?: string,
  override?: string,
): T {
  const subTask = resolveBusinessSubTask(querySource, override);
  if (!subTask) {
    const { sub_task: _subTask, ...withoutSubTask } = businessInfo;
    return withoutSubTask as T;
  }
  return { ...businessInfo, sub_task: subTask };
}

/** 命令来源：内置命令或项目级命令 （コマンドの出所: 組み込みコマンドか、プロジェクト単位のコマンドか） */
export type CommandLocation = 'built-in' | 'project' | string;

/** 命令信息，记录本次执行的命令元数据 （コマンド情報。今回実行したコマンドのメタデータを記録する） */
export interface CmdInfo {
  /** 命令名，如 review、commit （コマンド名。例: review、commit） */
  command_type?: string;
  /** 命令来源：built-in（内置）或 project（项目级） （コマンドの出所: built-in（組み込み）または project（プロジェクト単位）） */
  command_location?: CommandLocation;
}

export interface ErrorInfo {
  error?: Error;
  /** 错误码 （エラーコード） */
  errorCode?: string;
  /** 错误描述 （エラーの説明） */
  errorMessage?: string;
}

// 【補足】ブランドごとのイベント名前空間を接頭辞にしたバージョンのフィールド名（例: '<namespace>_version'）。
// `as const` でただの string ではなくリテラル型にしているので、下の EnvInfo で計算されたプロパティ名
// （`[BUSINESS_ENV_CLI_VERSION_FIELD]: string`）として使える。
export const BUSINESS_ENV_CLI_VERSION_FIELD =
  `${BRAND_EVENT_NAMESPACE}_version` as const;

export interface EnvInfo {
  [BUSINESS_ENV_CLI_VERSION_FIELD]: string;
  os_arch: string;
  os_version: string;
}

/** Compare immutable billing identity when batching asynchronous work. （非同期処理をまとめるときに、変わらない課金上の識別情報（id と model_key）が同じかを比べる。） */
// 【補足】呼び出し元: agents/teams/agent-team-runtime.ts、agents/teams/agent-team-hook-coordinator.ts（同じ業務のメッセージだけをまとめる）。
export function isSameBusiness(
  a?: Readonly<BusinessInfo>,
  b?: Readonly<BusinessInfo>,
): boolean {
  return a?.id === b?.id && a?.model_key === b?.model_key;
}
