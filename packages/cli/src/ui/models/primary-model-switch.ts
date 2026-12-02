/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import type { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: メイン（primary）モデルの切り替えを、管理者ポリシーの
// 認証方式制限（settings の security.auth.enforcedType）を確認してから実行する共通ヘルパー。
// 呼び出し元: packages/cli/src/ui/components/ModelDialog.tsx、packages/cli/src/ui/commands/modelCommand.ts、
// packages/cli/src/ui/opentui/dialog-data.ts。UI ごとにポリシー確認を書き忘れないよう 1 か所にまとめている。

// 【補足】ポリシー違反ならエラーメッセージ文字列、問題なければ undefined を返す。
// enforcedType か authType のどちらかが未設定なら制限なしとみなす。

export function modelAuthPolicyError(
  settings: LoadedSettings | undefined,
  authType: AuthType | undefined,
): string | undefined {
  const enforcedType = settings?.merged?.security?.auth?.enforcedType;
  if (enforcedType && authType && enforcedType !== authType) {
    return 'Authentication is restricted by policy.';
  }
  return undefined;
}

// 【補足】ポリシー違反なら例外を投げ、そうでなければ Config.switchModel() でモデルを切り替える。
// Parameters<Config['switchModel']>[2] は「switchModel の第 3 引数の型」を取り出す型演算で、
// core 側のオプション型を import せずに同じ型を再利用できる。
// initializeIfNeeded: true を常に付け、未初期化のコンテンツジェネレーターでも切替時に初期化させる【推測】。
export async function switchPrimaryModel(
  config: Config,
  settings: LoadedSettings,
  authType: AuthType,
  modelId: string,
  options?: Parameters<Config['switchModel']>[2],
): Promise<void> {
  const policyError = modelAuthPolicyError(settings, authType);
  if (policyError) throw new Error(policyError);
  await config.switchModel(authType, modelId, {
    ...options,
    initializeIfNeeded: true,
  });
}
