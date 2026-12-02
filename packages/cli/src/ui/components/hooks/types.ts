/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック管理ダイアログ（components/hooks/）で共有する表示用の型と、画面遷移のステップ定数。
// - 表示ツリー: HookEventDisplayInfo（イベント）→ HookMatcherDisplayInfo（マッチャーグループ）→ HookConfigDisplayInfo（フック設定）。
// - 主な利用元: HooksManagementDialog.tsx（データ構築・遷移管理）と各ステップ部品。index.ts から再エクスポートもされる。
import type {
  HookConfig,
  HooksConfigSource,
  HookEventName,
} from '@qwen-code/qwen-code-core';

// 【補足】終了コード 1 件分の説明。code は数値（0, 2 など）か 'Other'（それ以外すべて）の文字列。

export interface HookExitCode {
  code: number | string;
  description: string;
}

// 【補足】フックイベント 1 件分の表示情報。説明文類は constants.ts から、matcherGroups は設定から集めて埋める。
export interface HookEventDisplayInfo {
  event: HookEventName;
  shortDescription: string;
  description: string;
  exitCodes: HookExitCode[];
  matcherGroups: HookMatcherDisplayInfo[];
}

// 【補足】同じマッチャーを持つフック設定のグループ。sequential は順次実行（並列でなく 1 件ずつ）指定。
export interface HookMatcherDisplayInfo {
  matcher: string;
  sequential?: boolean;
  configs: HookConfigDisplayInfo[];
}

// 【補足】フック設定 1 件の表示情報。
// - config: settings に書かれたフック設定そのもの（command / http / function / prompt のユニオン型）
// - source / sourceDisplay / sourcePath: 設定元の種類、表示名、（拡張機能なら）そのパス
// - enabled: 実際に実行されるか（未承認・拒否済みのプロジェクトフックは false）
export interface HookConfigDisplayInfo {
  config: HookConfig;
  source: HooksConfigSource;
  sourceDisplay: string;
  sourcePath?: string;
  matcher?: string;
  sequential?: boolean;
  enabled: boolean;
  /** Withheld because the user rejected the project hooks block. （ユーザーがプロジェクトのフックブロックを拒否したため保留されている） */
  rejected?: boolean;
}

// 【補足】フック管理ダイアログの画面ステップ ID。HooksManagementDialog.tsx のナビゲーションスタックに積まれる。
// HOOKS_DISABLED=全体無効の案内、HOOKS_LIST=イベント一覧、HOOK_DETAIL=イベント詳細、
// HOOK_MATCHER_DETAIL=マッチャーグループ詳細、HOOK_CONFIG_DETAIL=個別フック詳細。
export const HOOKS_MANAGEMENT_STEPS = {
  HOOKS_DISABLED: 'hooks_disabled',
  HOOKS_LIST: 'hooks_list',
  HOOK_DETAIL: 'hook_detail',
  HOOK_MATCHER_DETAIL: 'hook_matcher_detail',
  HOOK_CONFIG_DETAIL: 'hook_config_detail',
} as const;

// 【補足】上の定数の値を集めたユニオン型（as const + typeof + keyof による enum 代替パターン）。
export type HooksManagementStep =
  (typeof HOOKS_MANAGEMENT_STEPS)[keyof typeof HOOKS_MANAGEMENT_STEPS];

// 【補足】ダイアログの props。onClose は DialogManager.tsx から uiActions.closeHooksDialog が渡される。
export interface HooksManagementDialogProps {
  onClose: () => void;
}
