/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorMessage, runLogger } from '@qwen-code/core';

// 【補足】このファイルの役割: 起動処理の 1 段階（phase）を実行し、開始・終了・所要時間・
// 成否を runLogger に記録する汎用ラッパー。失敗時は警告ログを出したうえで例外を
// そのまま再送出する（握りつぶさない）。
// 【補足】`<T>` はジェネリクス（Java と同じ考え方）で、action の戻り値型をそのまま返す。
// 現在の呼び出し元は startupPhase.test.ts のみ（本番コードからの利用は見当たらない）。
export async function runStartupPhase<T>(
  phase: string,
  sessionId: string | undefined,
  action: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  const context = `phase=${phase} pid=${process.pid} session_id=${sessionId ?? 'unknown'}`;
  runLogger.log(`[startup.phase] started ${context}`);

  try {
    const result = await action();
    runLogger.log(
      `[startup.phase] finished ${context} duration_ms=${Date.now() - startedAt} success=true`,
    );
    return result;
  } catch (error) {
    runLogger.warn(
      `[startup.phase] finished ${context} duration_ms=${Date.now() - startedAt} success=false error=${JSON.stringify(getErrorMessage(error))}`,
    );
    throw error;
  }
}
