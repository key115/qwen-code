/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { TimelineModel } from './buildTimeline';

// 【補足】このファイルの役割: タイムライン（ウォーターフォール）の表示範囲（ズーム・パン状態）を管理する
// React カスタム Hook。表示範囲はモデル（TimelineModel）に紐づけて保持し、モデルが作り直されたら
// （再読み込み・モード切替など）全体表示にリセットする。
// - components/artifacts/TrajectoryPanel.tsx / TrajectoryOverview.tsx / TrajectoryWaterfallCell.tsx が利用。
// 【補足】表示範囲（圧縮後の時間軸上のミリ秒）。

export interface TimelineViewport {
  start: number;
  end: number;
}

// 【補足】Hook の戻り値。viewport は現在のズーム範囲（undefined なら全体表示）、
// currentView() はイベントハンドラ内で最新の範囲を同期的に得る関数、applyViewport() は範囲の更新。
export interface TimelineViewportController {
  viewport: TimelineViewport | undefined;
  currentView: () => { start: number; length: number };
  applyViewport: (next: TimelineViewport | undefined) => void;
}

// 【補足】範囲と、それが属するモデル（of）の組。of が現在のモデルと違えば古い範囲として無視する。
interface ViewportState {
  viewport: TimelineViewport;
  of: TimelineModel;
}

export function useTimelineViewport(
  model: TimelineModel | undefined,
): TimelineViewportController {
  const [state, setState] = useState<ViewportState>();
  const latest = useRef<ViewportState | undefined>(undefined);

  useEffect(() => {
    if (state && state.of !== model) setState(undefined);
    if (latest.current && latest.current.of !== model)
      latest.current = undefined;
  }, [model, state]);

  const currentView = useCallback(() => {
    const current = model;
    const held = latest.current;
    if (!held || held.of !== current) {
      return { start: 0, length: current?.total ?? 0 };
    }
    return {
      start: held.viewport.start,
      length: held.viewport.end - held.viewport.start,
    };
  }, [model]);

  const applyViewport = useCallback(
    (next: TimelineViewport | undefined) => {
      const current = model;
      const value =
        next && current ? { viewport: next, of: current } : undefined;
      // Consecutive native wheel events can arrive before React renders.
      // （ネイティブの wheel イベントは React の再レンダー前に連続して届くことがある。
      //  そのため state だけでなく ref（latest）にも即座に書き、currentView() が最新値を読めるようにする）
      latest.current = value;
      setState(value);
    },
    [model],
  );

  return {
    viewport: state?.of === model ? state?.viewport : undefined,
    currentView,
    applyViewport,
  };
}
