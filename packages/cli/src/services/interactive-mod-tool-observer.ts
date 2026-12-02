/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  didWriteProjectContextFile,
  refreshMemoryAfterManagedWrite,
  refreshMemoryInstruction,
} from '@qwen-code/qwen-code-core/memory/refresh.js';
import type { CompletedToolCall } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';

// 【補足】このファイルの役割: Mods のツールミドルウェア経由で実行された「実試行（native attempt）」を
// 1 回ごとに観察し、通常のツール完了処理で行われる副作用を補う。
// Mod 経由では上位に届くのは Mod が書き換えた「論理的な完了」だけなので、実際に起きた書き込みに
// 基づく後処理（メモリ/コンテキストファイル変更時のシステム指示の再読込など）をここで行う。
// 呼び出し元: interactive-mod-tool-scheduler.ts の onNativeAttempt コールバックとして、
// packages/cli/src/ui/hooks/use-llm-stream.ts と packages/cli/src/ui/opentui/live-session.ts から渡される。
//
// 処理内容:
// 1) クライアント起点の呼び出しは対象外。
// 2) キャンセルでない（またはキャンセルでも実行自体は成功した）呼び出しを LLM クライアントに
//    「完了したツール呼び出し」として記録する。
// 3) 管理メモリへの書き込みがあれば refreshMemoryAfterManagedWrite でリフレッシュ。
// 4) それが行われず、成功した save_memory か（設定が有効なら）プロジェクトのコンテキストファイル
//    （QWEN.md 等）への書き込みがあれば、refreshMemoryInstruction でシステム指示を作り直す。
// 関連: packages/core/src/memory/refresh.ts
export async function observeInteractiveModTool(
  config: Config,
  call: CompletedToolCall,
  refreshContextFilesOnWrite: boolean,
): Promise<void> {
  if (call.request.isClientInitiated) return;
  const succeeded = call.response.executionStatus === 'success';
  if (call.status !== 'cancelled' || succeeded) {
    config
      .getLlmClient()
      ?.recordCompletedToolCall(call.request.name, call.request.args);
  }
  // 【補足】refresh.ts の関数群が受け取る「ツール実行結果の候補」形式に 1 件分を変換する。
  // `'success' as const` はリテラル型として扱わせる指定（string に広がらないようにする）。
  const candidates = [
    {
      toolName: call.request.name,
      args: call.request.args,
      status: succeeded ? ('success' as const) : ('error' as const),
    },
  ];
  const refreshed = await refreshMemoryAfterManagedWrite(config, candidates, {
    logContext: 'interactive Mod native attempt',
  });
  if (
    !refreshed &&
    succeeded &&
    (call.request.name === 'save_memory' ||
      (refreshContextFilesOnWrite &&
        didWriteProjectContextFile(candidates, config.getProjectRoot())))
  ) {
    await refreshMemoryInstruction(config, {
      logContext: 'interactive Mod native attempt',
    });
  }
}
