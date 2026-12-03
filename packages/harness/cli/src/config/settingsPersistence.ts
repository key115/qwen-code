/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ファイルへの書き込み（読み込み→変更→保存のトランザクション）を
// @qwen-code/resource の mutateSettingsFile に委譲し、CLI 側では診断ログの出力だけを追加する薄いラッパー。
// 呼び出し元: config/settings.ts（onInfrastructureError に logInfrastructureFailure を登録）、
// config/createCliSettingsService.ts。
// ファイルロック（複数の CLI プロセスが同時に書かないための排他制御）に問題が起きたときの
// 記録が主な関心事。

import * as path from 'node:path';
import { runLogger } from '@qwen-code/core';
import {
  mutateSettingsFile as mutateResourceSettingsFile,
  type SettingsFileMutation,
  type SettingsMutationOptions,
  type SettingsWriteResult,
} from '@qwen-code/resource';

export type { SettingsFileMutation, SettingsMutationOptions, SettingsWriteResult };

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    return String((error as NodeJS.ErrnoException).code ?? 'UNKNOWN');
  }
  return 'UNKNOWN';
}

// 【補足】ロックが奪われた（lock-compromised）・ロック解除に失敗した（unlock）など、
// 保存処理の基盤側の異常を警告ログに残す。フルパスではなくファイル名とエラーコードだけを
// 出すのは、ログに利用者のディレクトリ構成を残さないため【推測】。
export function logInfrastructureFailure(
  stage: 'lock-compromised' | 'unlock',
  logicalPath: string,
  error: unknown,
): void {
  runLogger.warn(
    `[SettingsPersistence] ${stage} (${path.basename(logicalPath)}, ${errorCode(error)})`,
  );
}

// 【補足】呼び出し元が渡した onInfrastructureError を包み、先に CLI のログ出力を行ってから
// 元のコールバックも呼ぶ。`?.()` はオプショナル呼び出しで、未指定（undefined）なら何もしない。
function withDiagnostics(
  options: SettingsMutationOptions,
): SettingsMutationOptions {
  return {
    ...options,
    onInfrastructureError: (stage, filePath, error) => {
      logInfrastructureFailure(stage, filePath, error);
      options.onInfrastructureError?.(stage, filePath, error);
    },
  };
}

/** Keep the CLI entry point while Resource owns the file transaction. */
// CLI の入口を維持し、ファイルトランザクションの管理は Resource に任せる。
export function mutateSettingsFile(
  logicalPath: string,
  mutation: SettingsFileMutation,
  options: SettingsMutationOptions = {},
): SettingsWriteResult {
  const normalizedPath = path.normalize(path.resolve(logicalPath));
  return mutateResourceSettingsFile(
    normalizedPath,
    mutation,
    withDiagnostics(options),
  );
}
