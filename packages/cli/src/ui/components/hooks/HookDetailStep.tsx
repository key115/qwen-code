/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック管理ダイアログの「イベント詳細」ステップの振り分け役。
// 選択されたイベントがマッチャー対応なら HookEventMatcherListStep（マッチャー一覧）を、
// 非対応なら HookEventHandlerListStep（フック一覧を直接）を描画する。
// - 呼び出し元: HooksManagementDialog.tsx（HOOK_DETAIL ステップ）。selectedIndex はそのまま子へ渡す。
// - キー操作側（HooksManagementDialog.tsx の useKeypress）も同じ supportsMatchers() で分岐しており、両者の判定を一致させている。
import type { HookEventDisplayInfo } from './types.js';
import { supportsMatchers } from './constants.js';
import { HookEventMatcherListStep } from './HookEventMatcherListStep.js';
import { HookEventHandlerListStep } from './HookEventHandlerListStep.js';

interface HookDetailStepProps {
  hook: HookEventDisplayInfo;
  selectedIndex: number;
}

export function HookDetailStep({
  hook,
  selectedIndex,
}: HookDetailStepProps): React.JSX.Element {
  if (supportsMatchers(hook.event)) {
    return (
      <HookEventMatcherListStep hook={hook} selectedIndex={selectedIndex} />
    );
  }
  return <HookEventHandlerListStep hook={hook} selectedIndex={selectedIndex} />;
}
