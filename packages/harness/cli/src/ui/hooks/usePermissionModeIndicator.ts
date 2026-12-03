/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hook that tracks the current permission mode.
 * Subscribes to PermissionModeChanged events for reactive updates.
 */
// 現在の権限モードを追跡するフック。
// PermissionModeChanged イベントを購読して変更を反映する。

import { useState, useEffect } from 'react';
import {
  type Config,
  type PermissionMode,
  coreEvents,
  CoreEvent,
  type PermissionModeChangedPayload,
} from '@qwen-code/core';

// 【補足】このファイルの役割: 現在の権限モード（PermissionMode: ツール実行時に確認を求めるか、
// 自動承認するか、計画のみか、など）を React の state として返すフック。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx。フッター等の権限モード表示に使われる。
// - Shift+Tab などでモードが切り替わるとコアが CoreEvent.PermissionModeChanged を発火し、それを購読して更新する。
export interface UsePermissionModeIndicatorArgs {
  config: Config;
}

export function usePermissionModeIndicator({
  config,
}: UsePermissionModeIndicatorArgs): PermissionMode {
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(() =>
    config.getPermissionMode(),
  );

  useEffect(() => {
    // 【補足】config が差し替わったときに、イベントを待たず最新値で同期し直す。
    setPermissionMode(config.getPermissionMode());

    const onModeChanged = ({ mode }: PermissionModeChangedPayload) => {
      setPermissionMode(mode);
    };

    coreEvents.on(CoreEvent.PermissionModeChanged, onModeChanged);
    return () => {
      coreEvents.off(CoreEvent.PermissionModeChanged, onModeChanged);
    };
  }, [config]);

  return permissionMode;
}
