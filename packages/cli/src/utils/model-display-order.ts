/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AvailableModel } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';

// 【補足】このファイルの役割: モデル選択 UI などでのモデル一覧の「表示用フィルタ」と「並び順」を決める。
// 主な呼び出し元: packages/cli/src/ui/components/ModelDialog.tsx、packages/cli/src/ui/opentui/dialog-data.ts、
// packages/cli/src/serve/workspace-providers-status.ts。
// ModelEntry は「model プロパティを持つ任意のオブジェクト」を表す構造的な型で、ジェネリクス `T extends ModelEntry`
// により呼び出し側の具体的な型（UI 用の項目型など）を保ったまま処理できる。
// Pick<AvailableModel, ...> は指定したプロパティだけを抜き出したユーティリティ型。
type ModelEntry = {
  model?: Pick<AvailableModel, 'authType' | 'isRuntimeModel'>;
};

// 【補足】Qwen サブスクリプションにサインインしていない場合、QWEN_SUBSCRIPTION 認証のモデルを一覧から除外する。
// signedIn のデフォルト値は呼び出し時に評価される（毎回 QwenSubscriptionSession でサインイン状態を確認）。
export function filterModelEntriesForDisplay<T extends ModelEntry>(
  entries: readonly T[],
  signedIn = new QwenSubscriptionSession().isSignedIn(),
): T[] {
  return entries.filter(
    ({ model }) => signedIn || model?.authType !== AuthType.QWEN_SUBSCRIPTION,
  );
}

// 【補足】Qwen サブスクリプションのモデル（実行時に追加されたモデルを除く）が 1 件でもあれば、
// 優先度 0: サブスクリプション → 1: Qwen OAuth → 2: その他・ランタイムモデル の順に並べ替える。
// 無ければ元の順序のコピーを返す。toSorted() は元配列を変更せず新しい配列を返す（ES2023 の非破壊ソート）。
export function sortModelEntriesForDisplay<T extends ModelEntry>(
  entries: readonly T[],
): T[] {
  if (
    !entries.some(
      ({ model }) =>
        model?.authType === AuthType.QWEN_SUBSCRIPTION && !model.isRuntimeModel,
    )
  ) {
    return [...entries];
  }

  const priority = ({ model }: ModelEntry): number => {
    if (!model || model.isRuntimeModel) return 2;
    if (model.authType === AuthType.QWEN_SUBSCRIPTION) return 0;
    return model.authType === AuthType.QWEN_OAUTH ? 1 : 2;
  };

  return entries.toSorted((left, right) => priority(left) - priority(right));
}
