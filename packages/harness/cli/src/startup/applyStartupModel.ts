/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { FatalInputError, type Config } from '@qwen-code/core';

// 【補足】このファイルの役割: 起動時に指定されたモデル（CLI の --model や settings の
// モデル設定）を、認証完了後に「実際に利用可能なモデル一覧」と突き合わせて確定させる
// 関数を提供する。
// 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（TUI）と
// packages/harness/cli/src/headless/headlessSession.ts（ヘッドレス実行）。

/** 认证就绪后统一校正 CLI 与 settings 的启动模型；目录匹配与回退由 Config 承担。 */
// （上の中国語コメントの訳）認証が整った後で、CLI と settings で指定された起動モデルを
// まとめて補正する。モデル一覧との照合とフォールバックは Config が担う。
// 【補足】戻り値は「config を受け取って Promise を返す関数」。クロージャ内の applied に
// 実行中/完了済みの Promise を保持し、何度呼ばれても補正処理は 1 回だけ走る（メモ化）。
// 失敗時は catch で applied を undefined に戻すので、次回の呼び出しで再試行できる。
export function createStartupModelApplier(
  modelInput: string | undefined,
): (config: Config) => Promise<void> {
  let applied: Promise<void> | undefined;
  return (config) => {
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。
    // `(async () => { ... })()` は即時実行の async 関数で、その Promise を保持する。
    applied ??= (async () => {
      if (modelInput !== undefined && !modelInput.trim()) {
        throw new FatalInputError('--model must not be empty.');
      }
      // 【補足】プロバイダーから利用可能なモデル一覧を取得し、その結果を基に Config 側で
      // 現在のモデルを一覧中のものへ合わせる（一覧が空なら modelsWereAwaited=false として扱う）。
      const models = await config.getModelProviderManager().listModels();
      await config.reconcileModelWithListedModels({
        modelsWereAwaited: models.length > 0,
      });
    })().catch((error) => {
      applied = undefined;
      throw error;
    });
    return applied;
  };
}
