/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メモリ（QWEN.md 等の指示ファイル）読み込み時に
// InstructionsLoaded フックイベントを発火するコールバックを生成する。
// packages/core/src/config/config.ts でメモリ探索（memoryDiscovery）の onInstructionsLoaded
// オプションとして渡され、指示ファイルが 1 つ読み込まれるたびに呼ばれる。
// 実際の発火処理は hookSystem.ts の HookSystem.fireInstructionsLoadedEvent() に委譲する。

import type { InstructionsLoadedNotification } from '../memory/memoryDiscovery.js';
import type { HookSystem } from './hookSystem.js';
import { HookEventName } from './types.js';

// 【補足】関数型の型エイリアス。Java の関数型インターフェース（Consumer 相当で戻り値が
// CompletableFuture<Void>）に近い。通知を受け取り、完了を Promise で返す。
export type InstructionsLoadedCallback = (
  notification: InstructionsLoadedNotification,
) => Promise<void>;

/**
 * Create the informational InstructionsLoaded callback used by memory loaders.
 * The hook result is intentionally ignored: this event reports loaded
 * instruction files and does not gate memory discovery.
 *
 * 日本語
 * メモリローダーが使う、情報提供目的の InstructionsLoaded コールバックを生成する。
 * フックの結果は意図的に無視する。このイベントは読み込まれた指示ファイルを報告するだけで、
 * メモリ探索の可否を左右（ゲート）するものではない。
 *
 * 【補足】getHookSystem を値ではなく関数（遅延取得 / lazy getter）で受け取るのは、
 * コールバック生成時点では HookSystem がまだ初期化されていない可能性があるため【推測】。
 * signal（中断シグナル / AbortSignal）はフック実行のキャンセルに使われる。
 */
export function createInstructionsLoadedCallback(
  getHookSystem: () => HookSystem | undefined,
  signal?: AbortSignal,
): InstructionsLoadedCallback {
  return async (notification: InstructionsLoadedNotification) => {
    const hookSystem = getHookSystem();
    // 【補足】`?.`（オプショナルチェーン）により hookSystem が undefined なら式全体が undefined
    // となり、`!undefined` で早期 return する。該当イベントのフックが未登録なら何もしない
    // （無駄な入力組み立てを避ける高速経路）。
    if (!hookSystem?.hasHooksForEvent(HookEventName.InstructionsLoaded)) {
      return;
    }

    await hookSystem.fireInstructionsLoadedEvent(
      notification.filePath,
      notification.memoryType,
      notification.loadReason,
      {
        triggerFilePath: notification.triggerFilePath,
        parentFilePath: notification.parentFilePath,
      },
      signal,
    );
  };
}
