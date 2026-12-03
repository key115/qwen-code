/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Model } from './model.js';
import type { ModelConfig } from './model.js';

// 【補足】このファイルの役割: モデル選択の結果型（ModelSelection / ModelSelectResult）の定義。
// ModelSelector.select()（modelSelector.ts）の戻り値であり、以後のリクエスト生成
// （modelStreamRequest.ts の ModelStreamRequest.selection）にそのまま渡される。

/**
 * Immutable answer produced by one model-selection operation.
 *
 * A resolution only names the model: the provider that executes it is never
 * part of the answer — a provider must be anchored first, and the model is
 * then solved inside that provider's own candidate pool. Request messages,
 * tools, credentials, transport targets, and routing implementation details
 * do not belong here.
 *
 * 日本語
 * 1 回のモデル選択操作が出す不変（immutable）な答え。
 *
 * 選択結果が示すのはモデルだけで、それを実行するプロバイダーは答えに含めない。
 * まずプロバイダーを確定（anchor）し、その後そのプロバイダー自身の候補の中でモデルを決める。
 * リクエストのメッセージ、ツール、認証情報、送信先、ルーティングの実装詳細はここに含めない。
 * 【補足】プロバイダーは model.source（providerId）から引ける。
 */
export interface ModelSelection {
  readonly model: Model;
  /** 最终配置：已合并、已裁剪。下游只读。 （最終設定: マージ済み・補正済み。下流は読み取り専用） */
  readonly config: ModelConfig;
}

// 【補足】ホストのポリシーが付けるラベル（タスク ID 等）。課金や統計の帰属に使われる【推測】。
export interface ModelPolicyLabels {
  taskId?: string;
  subTask?: string;
}

// 【補足】選択結果に「どう決まったか」のフラグを加えたもの。各フラグは true か未定義のみ（`?: true`）。
export interface ModelSelectResult extends ModelSelection {
  /** 本次原样复用了父快照或兼容结果，没有重新选模。 （親スナップショットや互換結果をそのまま再利用し、選び直していない） */
  reusedSelection?: true;
  /** 只完成了压缩父选择准备，尚未执行最终压缩策略。 （圧縮用の親選択の準備だけを済ませ、最終的な圧縮ポリシーはまだ実行していない） */
  preparedParentOnly?: true;
  /** 本地压缩路由失败后复用父选择，保留调用方原有来源归因。 （ローカルの圧縮用ルーティングが失敗したので親選択を再利用した。呼び出し元の本来の帰属情報は保持する） */
  fallbackToParent?: true;
  /** 存在表示本次执行过宿主策略，空 labels 也不能误用旧标签。 （存在すれば今回ホストのポリシーを実行したことを表す。labels が空でも古いラベルを流用してはならない） */
  policy?: { labels?: ModelPolicyLabels; overridden: boolean };
}
