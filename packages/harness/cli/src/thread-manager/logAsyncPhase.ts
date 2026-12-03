/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '@qwen-code/core';

// 【補足】このファイルの役割: 非同期処理の 1 段階を実行し、その開始・終了（成功/失敗）と
// 経過時間を '[daemon.phase]' としてログに残すラッパー。
// 公開元: packages/harness/cli/daemon-host.ts から再エクスポートされ、デーモンホスト
// （製品側）が利用する。

/** 只记录阶段边界，不记录返回值或异常内容，也不改变业务执行结果。 */
// （上の中国語コメントの訳）段階の境界だけを記録し、戻り値や例外の内容は記録しない。
// 業務処理の実行結果も変えない。
export async function logAsyncPhase<T>(
  name: string,
  run: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  const log = (
    event: 'started' | 'finished',
    status?: 'resolved' | 'rejected',
  ) => {
    try {
      runLogger.log('[daemon.phase]', {
        name,
        event,
        durationMs: Date.now() - startedAt,
        ...(status ? { status } : {}),
      });
    } catch {
      // 日志写入失败不能阻止启动或覆盖原始异常。
      // （上の中国語コメントの訳）ログの書き込み失敗で起動を止めたり、元の例外を上書きしたり
      // してはならない。
    }
  };
  // 【補足】失敗時もログ後に同じ例外を再送出するので、呼び出し側から見た挙動は run() と同じ。
  log('started');
  try {
    const result = await run();
    log('finished', 'resolved');
    return result;
  } catch (error) {
    log('finished', 'rejected');
    throw error;
  }
}
