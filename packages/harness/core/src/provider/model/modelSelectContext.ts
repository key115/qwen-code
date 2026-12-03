/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Model, ModelConfig, ReasoningEffortLevel } from './model.js';
import type { ModelSelection } from './modelSelection.js';

// 【補足】このファイルの役割: モデル選択（ModelSelector.select()）への入力型 ModelSelectContext と、
// その構成要素（用途 ModelPurpose、リクエスト単位の上書き、ホストポリシー向け情報）の定義。
// 呼び出し側（メインのチャットループ、サブエージェント、圧縮処理、hook など）がこれを組み立て、
// provider/impl/modelProviderManager.ts → sessionModelSelector.ts へ渡してモデルと設定を決める。

// 【補足】1 回のリクエストだけに効くモデル指定の上書き。
export interface RequestModelOverride {
  /** 省略时按业务用途选择模型，只覆盖本次配置。 （省略時は用途に応じてモデルを選び、今回の設定だけを上書きする） */
  key?: string;
  config?: ModelConfig;
}

// 【補足】ホスト（SDK 利用側など）のモデル選択ポリシー（ModelSelectionPolicy、modelSelector.ts）に
// 渡す判断材料。セッション ID、ターン番号、エージェント情報、累積トークン使用量、リトライ情報など。
export interface ModelPolicyInput {
  sessionId: string;
  turnIndex: number;
  agentId?: string;
  agentType?: string;
  cumulativeUsage?: { input_tokens: number; output_tokens: number };
  retry?: { attempt: number; lastError: string; lastModelId: string };
}

/** Workload category for one model-selection decision. （1 回のモデル選択判断における処理の種類（用途）） */
// 【補足】例: 'main' はメイン会話、'compact' は履歴圧縮の要約、'title' はセッションタイトル生成、
// 'auto_permission' は自動許可判定の分類器。用途ごとに軽量モデルへ振り分けるなどの判断に使う。
export type ModelPurpose =
  | 'main'
  | 'side_question'
  | 'fork'
  | 'plan'
  | 'task'
  | 'compact'
  | 'auto_permission'
  | 'insights'
  | 'title'
  | 'summary'
  | 'suggestion'
  | 'generate'
  | 'hook_prompt'
  | 'web_fetch';

/**
 * select 入参，调用方直接构造。
 *
 * 不含消息、工具、凭据或传输信息；按显式模型、父选择、会话默认值定位 Provider。
 *
 * 日本語
 * select の入力。呼び出し側が直接組み立てる。
 *
 * メッセージ・ツール・認証情報・通信情報は含まない。明示されたモデル、親の選択結果、
 * セッションの既定値の順でプロバイダーを特定する。
 */
export interface ModelSelectContext {
  /** 业务用途；会话 selector 将旁问和 fork 映射到原有基础选模用途。 （用途。セッション selector は side_question と fork を既存の基本用途に読み替える） */
  readonly purpose: ModelPurpose;

  /** 会话主模型：调用方可省略，由 Manager 在委派 Provider 前补齐，以会话锚点为准。 （セッションのメインモデル。呼び出し側は省略可で、Manager がプロバイダーに委譲する前にセッションのアンカー（anchor）を基準に補う） */
  readonly mainModel?: Model;

  /** 锚点：父请求的选择（子任务、compact、hook、fork 继承）。 （アンカー: 親リクエストの選択結果。サブタスク・compact・hook・fork が引き継ぐ） */
  readonly parentSelection?: ModelSelection;

  // 【補足】明示的な上書き。確定済みの ModelSelection か、key/config の部分指定（RequestModelOverride）のどちらか。
  readonly overrideSelection?: ModelSelection | RequestModelOverride;

  /** 循环调整所依据的当前选择；没有 adjustment 时不作为复用入口。 （ループ内の調整の基準となる現在の選択。adjustment が無いときは再利用の入口として使わない） */
  readonly modelResolution?: ModelSelection;

  /** 循环中的业务变化；调整时 modelResolution 是当前选择。 （ループ中の業務的な変化。調整時は modelResolution が現在の選択） */
  // 【補足】kind で種類を判別するユニオン型: スキルによるモデル変更 / 推論強度変更 / 出力上限変更。
  readonly adjustment?:
    | { readonly kind: 'skill-model'; readonly key: string }
    | { readonly kind: 'skill-effort'; readonly effort: ReasoningEffortLevel }
    | { readonly kind: 'output-limit'; readonly maxOutputTokens: number };

  /** 仅原本参与宿主策略的请求提供；普通工具选模不隐式触发宿主。 （本来ホストのポリシーに関わるリクエストだけが指定する。通常のツール用のモデル選択ではホストを暗黙に呼ばない） */
  readonly request?: ModelPolicyInput;
  // 【補足】中断シグナル（AbortSignal）。ユーザーのキャンセル時に非同期の選択処理（ポリシー呼び出し等）を打ち切る。
  readonly signal?: AbortSignal;
}

/** 手动压缩可先准备父选择，最终选模仍由压缩管线按需触发。 （手動圧縮では先に親の選択を準備でき、最終的なモデル選択は圧縮パイプラインが必要時に行う） */
// 【補足】`extends` で ModelSelectContext を拡張し、purpose をリテラル型 'compact' に絞り込んでいる。
export interface CompactModelSelectContext extends ModelSelectContext {
  readonly purpose: 'compact';
  /** 压缩摘要专用：复用准备阶段已完成的选择，不重复执行准备规则或 SDK 策略。 （圧縮要約専用: 準備段階で済んだ選択を再利用し、準備ルールや SDK ポリシーを再実行しない） */
  readonly compactSelection?: ModelSelection;
  /** 没有父快照时的原始模型名与显式配置，不包含模型补齐的默认值。 （親スナップショットが無いときの元のモデル名と明示設定。モデル側で補われた既定値は含まない） */
  readonly parentOverride?: RequestModelOverride & { key: string };
  // 【補足】true のとき「親選択の準備だけ」を行う（結果は ModelSelectResult.preparedParentOnly で示される）。
  readonly prepareParent?: true;
}
