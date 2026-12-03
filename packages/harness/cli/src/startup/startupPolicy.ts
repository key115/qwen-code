/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { StartupMode } from './determineStartupMode.js';

// 【補足】このファイルの役割: 起動モード（interactive/headless/daemon/acp）ごとの
// 起動方針（StartupPolicy）を組み立てる。方針の内容は
// (1) MCP サーバー初期化をどこまで待つか、(2) どのモジュールを先読み（preload）するか、
// (3) 遅延クリーンアップをいつ・何ミリ秒後に始めるか。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts の buildStartupPolicy()。
// cleanup は startupCoordinator.ts が、mcpInitializationWait は Config 生成時に参照する。

// 【補足】MCP 初期化の待ち方。'none' は待たない、'budget' は一定の時間予算内だけ待つ、
// 'full' は完了まで待つ【推測】（名前からの推測）。
export type StartupMcpInitializationWait = 'none' | 'budget' | 'full';

export type StartupCleanupPhase =
  | 'disabled'
  | 'afterModeEntry'
  | 'afterSdkInitialize'
  | 'afterFirstRender';

// 【補足】ref: false はタイマーを unref() し、クリーンアップ待ちのタイマーだけが残っていても
// Node.js プロセスの終了を妨げないようにする指定（utils/deferredStartupTasks.ts 参照）。
export interface StartupCleanupPolicy {
  phase: StartupCleanupPhase;
  delayMs?: number;
  ref: boolean;
}

export interface StartupPreloadPolicy {
  interactiveUI: boolean;
  headlessSession: boolean;
  terminalCapabilityModule: boolean;
}

export interface StartupPolicy {
  mode: StartupMode;
  mcpInitializationWait: StartupMcpInitializationWait;
  preload: StartupPreloadPolicy;
  cleanup: StartupCleanupPolicy;
}

// 【補足】非対話モード共通の既定値。`satisfies` は「この型に適合するかを検査するが、
// 変数の型自体は推論されたより具体的な型（例: phase は 'afterModeEntry' リテラル）のまま
// にする」演算子。Java には無い TypeScript 4.9 以降の機能。
const NON_INTERACTIVE_DEFAULTS = {
  mcpInitializationWait: 'budget',
  preload: {
    interactiveUI: false,
    headlessSession: false,
    terminalCapabilityModule: false,
  },
  cleanup: {
    phase: 'afterModeEntry',
    delayMs: 5000,
    ref: false,
  },
} satisfies Pick<
  StartupPolicy,
  'mcpInitializationWait' | 'preload' | 'cleanup'
>;

// 【補足】対話モードは MCP を待たずに描画を優先し、UI と端末機能モジュールを先読みして、
// クリーンアップは初回描画の後に回す。headless はヘッドレスセッションを先読み、daemon は
// MCP を待たない、acp は既定値どおり。default 節の never 代入は網羅性チェック。
export function buildStartupPolicy(mode: StartupMode): StartupPolicy {
  switch (mode.kind) {
    case 'interactive':
      return {
        mode,
        mcpInitializationWait: 'none',
        preload: {
          interactiveUI: true,
          headlessSession: false,
          terminalCapabilityModule: true,
        },
        cleanup: {
          phase: 'afterFirstRender',
          delayMs: 5000,
          ref: false,
        },
      };
    case 'headless':
      return {
        ...NON_INTERACTIVE_DEFAULTS,
        mode,
        preload: {
          ...NON_INTERACTIVE_DEFAULTS.preload,
          headlessSession: true,
        },
      };
    case 'daemon':
      return {
        ...NON_INTERACTIVE_DEFAULTS,
        mode,
        mcpInitializationWait: 'none',
      };
    case 'acp':
      return {
        ...NON_INTERACTIVE_DEFAULTS,
        mode,
      };
    default: {
      const exhaustive: never = mode;
      return exhaustive;
    }
  }
}
