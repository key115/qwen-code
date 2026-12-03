/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';
import {
  ModelNotAvailableError,
  ModelNotFoundError,
} from '../utils/httpErrors.js';
import type { ModelConfig } from './model/model.js';
import type { ModelSelection } from './model/modelSelection.js';
import type { ModelProviderManager } from './impl/modelProviderManager.js';

// 【補足】このファイルの役割: セッション（会話）単位のモデル選択を支える補助関数群。
// - resolveModelSelectionOverride: モデル key を上書き用の ModelSelection に変換する
//   （呼び出し元: impl/sessionModelSelector.ts、hooks/hookRunner.ts）。
// - createModelRequestGuard: 非同期の準備中にセッションのモデルが切り替わっていないかを検査する関数を作る
//   （呼び出し元: config/config.ts）。
// - synchronizeSessionModelProvider: 設定上のセッションモデルを ModelProviderManager のメインモデル（アンカー）に反映する。

/** 将业务边界的模型 key 兑换为覆盖选择；不切换主模型，也不读取会话偏好。 （業務境界で受け取ったモデル key を上書き用の選択結果に変換する。メインモデルは切り替えず、セッションの設定も読まない） */
// 【補足】`Pick<T, 'a'>` は T から指定メソッドだけを取り出した型。必要最小限の依存にするのでテストでモックしやすい。
export async function resolveModelSelectionOverride(
  manager: Pick<ModelProviderManager, 'getModel'>,
  key: string,
  config: ModelConfig = {},
): Promise<ModelSelection> {
  const model = await manager.getModel(key);
  if (!model) {
    throw new ModelNotAvailableError(`Model '${key}' is unavailable.`);
  }
  return { model, config };
}

/** 捕获请求身份；每个异步准备阶段结束后校验，阻止旧请求继续选模。 （リクエストの身元を記録しておき、非同期の準備段階が終わるたびに照合して、古いリクエストがモデル選択を続けるのを防ぐ） */
// 【補足】仕組み: 作成時点のモデル key・リクエスト識別子・セッション ID・マネージャーを保存し、返す関数（クロージャ）が
// 呼ばれるたびに現在値と比較する。どれかが変わっていれば（例: await 中にユーザーが /model で切り替えた）例外を投げる。
// 中断シグナルが立っていれば throwIfAborted() で AbortError を投げる。
export function createModelRequestGuard(
  config: Pick<
    Config,
    | 'getModel'
    | 'getModelProviderManager'
    | 'getModelRequestIdentity'
    | 'getSessionId'
  >,
  signal?: AbortSignal,
): () => void {
  signal?.throwIfAborted();
  const key = config.getModel();
  const identity = config.getModelRequestIdentity();
  const sessionId = config.getSessionId();
  const manager = config.getModelProviderManager();
  return () => {
    signal?.throwIfAborted();
    if (
      key !== config.getModel() ||
      identity !== config.getModelRequestIdentity() ||
      sessionId !== config.getSessionId() ||
      manager !== config.getModelProviderManager()
    ) {
      throw new Error(
        'Session model changed while preparing ModelProvider selection.',
      );
    }
  };
}

/** Reconcile the session anchor after auth, CLI/resume selection, or a model switch. （認証、CLI 引数／セッション再開でのモデル選択、モデル切り替えの後に、セッションのアンカーを整合させる） */
// 【補足】手順:
// 1. 全プロバイダーのモデル一覧を取得（raceWithAbortSignal で中断可能にする）。
// 2. key がカスタムプロバイダーの登録モデル（`<providerId>/<model>` 形式）なら所有者は '/' の前、それ以外は 'qoder'。
// 3. key と所有者が一致するモデルを探し、無ければ ModelNotFoundError(404)。
// 4. 見つかれば manager.setMainModel(model, false) でメインモデルに設定する（persist=false: settings へは保存しない）。
// 各 await の後で assertCurrent() を呼び、その間にセッションのモデルが変わっていたら中止する。
export async function synchronizeSessionModelProvider(
  config: Pick<
    Config,
    | 'getModel'
    | 'getModelProviderManager'
    | 'getModelRequestIdentity'
    | 'getSessionId'
    | 'isConfiguredCustomProviderModelKey'
  >,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const key = config.getModel();
  const assertCurrent = createModelRequestGuard(config, signal);
  const manager = config.getModelProviderManager();
  const models = await raceWithAbortSignal(manager.listModels(), signal);
  assertCurrent();
  // 已列举的官方模型参与本地声明判断，避免未启用的同 key 声明遮蔽它。
  // （一覧にある公式モデルもローカル宣言の判定材料に渡し、有効化されていない同じ key の宣言が公式モデルを覆い隠さないようにする）
  const listed = models.find((entry) => entry.key === key);
  const owner = config.isConfiguredCustomProviderModelKey(key, listed)
    ? key.slice(0, key.indexOf('/'))
    : 'qoder';
  const model = models.find(
    (entry) => entry.key === key && entry.source === owner,
  );
  assertCurrent();
  if (!model) {
    throw new ModelNotFoundError(
      `Session model "${key}" is unavailable in ModelProvider.`,
      404,
    );
  }
  manager.setMainModel(model, false);
}
