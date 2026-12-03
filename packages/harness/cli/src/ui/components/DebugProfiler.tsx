/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 開発者向けの描画プロファイラー表示（/profile で切り替え）。
// 「Renders: 120 (total), 3 (idle), 0 (flicker)」のように、Ink の描画回数と異常な描画の回数を出す。
// - idle フレーム: ユーザー操作やイベントが無いのに描画されたフレーム。多発すると React の状態更新が
//   無限ループしている疑いがある（判定ロジックは profiler-state.ts の checkForIdleFrames()）。
// - flicker フレーム: 内容が画面高さを超えてちらつきが起きたフレーム。
// このコンポーネントは「何が正当な操作か」を profiler に教える役（イベント購読）と、結果の表示を担う。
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

// 【補足】showDebugProfiler が false でも、マウントされている間は計測（イベント購読・定期チェック）を続ける。
// 表示だけを切り替える構造。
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
  // 【補足】useEffect の第 2 引数が [] なのでマウント時に 1 回だけ実行され、return した関数が
  // アンマウント時の後始末（cleanup）になる。Java でいう init/destroy の組。
  // profilersActive はプロファイラーが動作中かのカウンタで、0 のときは計測をスキップする。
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

  // 【補足】1 秒ごとに「操作から離れて描画されたフレーム」を集計する。直近 1 秒に 5 回以上あれば
  // デバッグコンソールを開いてエラーログを出す（profiler-state.ts 側の処理）。
  useEffect(() => {
    const updateInterval = setInterval(() => {
      profiler.checkForIdleFrames();
    }, 1000);
    return () => clearInterval(updateInterval);
  }, []);

  // 【補足】ちらつき（Flicker）イベントの購読。高さ制限（constrainHeight）が無効なときは画面からはみ出すのが
  // 意図した動作なので数えない。constrainHeight が変わるたびに登録し直す（戻り値が解除関数）。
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

  // 【補足】key={forceRefresh} を変えることで React に要素を作り直させ、profiler（React の state ではない
  // ただのオブジェクト）の最新値を表示に反映させる。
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
