/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelConfig } from './model.js';
import type {
  ModelSelection,
  ModelSelectResult,
  ModelPolicyLabels,
} from './modelSelection.js';
import type {
  ModelSelectContext,
  ModelPolicyInput,
  RequestModelOverride,
} from './modelSelectContext.js';

// 【補足】このファイルの役割: モデル選択器 ModelSelector と、選択処理に差し込む関数型
// （エージェント既定値の読み取り、ホストのポリシー、事前準備）の定義。
// 実装は provider/impl/sessionModelSelector.ts、customModelSelector.ts、および
// provider/impl/modelProviderManager.ts（全体の窓口）。

// 【補足】ModelSelectContext を受け取り、使うモデルと確定済み設定（ModelSelectResult）を非同期に返す。
export interface ModelSelector {
  /** 统一选模上下文；会话锚点由 Manager 委派前补齐。 （統一されたモデル選択コンテキスト。セッションのアンカーは Manager が委譲前に補う） */
  select(context: ModelSelectContext): Promise<ModelSelectResult>;
}

/** 读取 Agent 定义配置及可用的登记模型；不保存本次 query 的覆盖要求。 （エージェント定義の設定と利用可能な登録済みモデルを読む。今回の query の上書き要求は保持しない） */
// 【補足】以下はいずれも「関数型」の型エイリアス（Java の関数型インターフェースに相当）。
export type ReadAgentSelectionDefaults = (
  request: Pick<ModelPolicyInput, 'agentId' | 'agentType'>,
  purpose?: 'task' | 'fork',
) => RequestModelOverride | undefined;

// 【補足】ホスト（SDK 利用側など）が差し込むモデル選択ポリシー。基本の選択結果を見て、
// 別の key / config / labels を返せば上書き、undefined を返せばそのまま採用される。
export type ModelSelectionPolicy = (
  context: ModelSelectContext,
  baseSelection: ModelSelection | undefined,
) => Promise<
  | {
      key?: string;
      config?: ModelConfig;
      labels?: ModelPolicyLabels;
    }
  | undefined
>;

// 【補足】select の前に入力コンテキストを加工する前処理フック（例: mainModel 等の補完）。
export type PrepareModelSelection = (
  input: ModelSelectContext,
) => Promise<ModelSelectContext>;
