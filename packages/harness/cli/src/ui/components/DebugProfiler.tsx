/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Text } from 'ink';
import { useEffect, useState } from 'react';
import { theme } from '../semantic-colors.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { appEvents, AppEvent } from '../../utils/events.js';
import { coreEvents, CoreEvent } from '@qwen-code/core';

// Re-export profiler state from the standalone module (no ink dependency)
// to maintain backward compatibility for existing importers.
// 既存のインポート元との互換性を保つため、Ink に依存しない独立したモジュールからプロファイラーの状態を再エクスポートする。
export {
  profiler,
  ACTION_TIMESTAMP_CAPACITY,
  FRAME_TIMESTAMP_CAPACITY,
} from './profiler-state.js';

// Import for local use in the component
// コンポーネント内で使うためのインポート。
import { profiler } from './profiler-state.js';

export const DebugProfiler = () => {
  const { showDebugProfiler, constrainHeight } = useUIState();
  const [forceRefresh, setForceRefresh] = useState(0);

  // Effect for listening to stdout resize and core/app events.
  // Note: stdin action tracking is handled directly in App.tsx's
  // processKeysInBatch (stdin.on('data') is unreliable when App uses
  // stdin.on('readable') + read()).
  // 標準出力のサイズ変更とコアおよびアプリのイベントを監視する。
  // 標準入力による操作は App.tsx の processKeysInBatch で直接記録する。
  // App が readable イベントと read() を使っているとき、data イベントによる取得は安定しないため。
  useEffect(() => {
    profiler.profilersActive++;
    const stdout = process.stdout;

    const handler = () => {
      profiler.reportAction();
    };

    stdout.on('resize', handler);

    // Register handlers for all core and app events to ensure they are
    // considered "actions" and don't trigger spurious idle frame warnings.
    // These events are expected to trigger UI renders.
    // コアとアプリのすべてのイベントを操作として記録するハンドラーを登録する。
    // これらのイベントで画面が描画されるのは想定どおりなので、何も起きていないのに描画したという誤警告を防ぐ。
    for (const eventName of Object.values(CoreEvent)) {
      coreEvents.on(eventName, handler);
    }

    for (const eventName of Object.values(AppEvent)) {
      appEvents.on(eventName, handler);
    }

    // Register handlers for extension lifecycle events emitted on coreEvents
    // but not part of the CoreEvent enum, to prevent false-positive idle warnings.
    // coreEvents で通知されても CoreEvent 列挙型に含まれない拡張機能のライフサイクルイベントにもハンドラーを登録し、待機中の描画と誤判定されるのを防ぐ。
    const extensionEvents = [
      'extensionsStarting',
      'extensionsStopping',
    ] as const;
    for (const eventName of extensionEvents) {
      coreEvents.on(eventName, handler);
    }

    return () => {
      stdout.off('resize', handler);

      for (const eventName of Object.values(CoreEvent)) {
        coreEvents.off(eventName, handler);
      }

      for (const eventName of Object.values(AppEvent)) {
        appEvents.off(eventName, handler);
      }

      for (const eventName of extensionEvents) {
        coreEvents.off(eventName, handler);
      }

      profiler.profilersActive--;
    };
  }, []);

  useEffect(() => {
    const updateInterval = setInterval(() => {
      profiler.checkForIdleFrames();
    }, 1000);
    return () => clearInterval(updateInterval);
  }, []);

  useEffect(
    () => profiler.registerFlickerHandler(constrainHeight),
    [constrainHeight],
  );

  // Effect for updating stats
  // 統計の表示を更新するための effect。
  useEffect(() => {
    if (!showDebugProfiler) {
      return;
    }
    // Only update the UX infrequently as updating the UX itself will cause
    // frames to run so can disturb what we are measuring.
    // 画面の更新自体がフレームを発生させ、測定に影響し得るため、測定結果の表示は低い頻度で更新する。
    const forceRefreshInterval = setInterval(() => {
      setForceRefresh((f) => f + 1);
      profiler.reportAction();
    }, 4000);
    return () => clearInterval(forceRefreshInterval);
  }, [showDebugProfiler]);

  if (!showDebugProfiler) {
    return null;
  }

  return (
    <Text color={theme.status.warning} key={forceRefresh}>
      Renders: {profiler.numFrames} (total),{' '}
      <Text color={theme.status.error}>{profiler.totalIdleFrames} (idle)</Text>,{' '}
      <Text color={theme.status.error}>
        {profiler.totalFlickerFrames} (flicker)
      </Text>
    </Text>
  );
};
