/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorkspaceRuntime } from './workspace-registry.js';
import { getWorkspaceRuntimeCoordinatorIfSupported } from './workspace-runtime-coordinator.js';

// 【補足】このファイルの役割: ワークスペースを削除（登録解除）してよいかを判断するために、
// そのワークスペースで進行中の作業量（セッション数、実行中プロンプト、ACP 接続など）を集計する。
// - 呼び出し元: serve/server.ts、serve/routes/workspace-management.ts。
// - どれかが 0 より大きければ「まだ使用中」と判断され、削除が拒否・延期される【推測】。

// 【補足】各フィールドは件数。workspaceRuntime だけは「ランタイムに実行中の作業があれば 1、
// なければ 0」というフラグ的な値。
export interface WorkspaceRemovalActivity {
  sessions: number;
  activePrompts: number;
  pendingSessionStarts: number;
  acpConnections: number;
  memoryTasks: number;
  channelWorkers: number;
  voiceSessions: number;
  workspaceRuntime: number;
}

// 【補足】runtime.bridge（ACP 子プロセスとのブリッジ）から得る値と、呼び出し側が渡す
// コントローラー由来・ACP 由来の件数を 1 つのオブジェクトに合成する。
// controllerActivity / acpActivity はデフォルト引数（省略時はすべて 0）。
// `?.hasActiveWork() === true` は、コーディネーターが未対応（undefined）の場合も false 扱いにする書き方。
export function readWorkspaceActivity(
  runtime: WorkspaceRuntime,
  controllerActivity = {
    pendingSessionStarts: 0,
    channelWorkers: 0,
    voiceSessions: 0,
  },
  acpActivity = { acpConnections: 0, memoryTasks: 0 },
): WorkspaceRemovalActivity {
  return {
    ...controllerActivity,
    ...acpActivity,
    sessions: runtime.bridge.sessionCount,
    activePrompts: runtime.bridge.activePromptCount,
    workspaceRuntime:
      getWorkspaceRuntimeCoordinatorIfSupported(runtime)?.hasActiveWork() ===
      true
        ? 1
        : 0,
  };
}
