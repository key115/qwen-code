/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import Spinner from './InkSpinner.js';
import { type ComponentProps, useEffect } from 'react';
import { debugState } from '../debug.js';
import { useSettings } from '../contexts/SettingsContext.js';

// 【補足】このファイルの役割: CLI 全体で使う「くるくる回る」読み込み表示（スピナー）のラッパー。
// - 設定 ui.showSpinner が false ならスピナーを描画しない（null を返す）。
// - 表示中はデバッグ用カウンタ debugNumAnimatedComponents を増やし、アンマウント時
//   （useEffect のクリーンアップ関数）で減らす。profiler-state.ts はこの数を見て、
//   アニメーションによる再描画を「アイドル中の無駄な描画」と誤判定しないようにしている。

// 【補足】ComponentProps<typeof Spinner> は「Spinner コンポーネントが受け取る props の型」を取り出す型演算。
export type SpinnerProps = ComponentProps<typeof Spinner>;

export const CliSpinner = (props: SpinnerProps) => {
  const settings = useSettings();
  const shouldShow = settings.merged.ui?.showSpinner !== false;

  useEffect(() => {
    if (shouldShow) {
      debugState.debugNumAnimatedComponents++;
      return () => {
        debugState.debugNumAnimatedComponents--;
      };
    }
    return undefined;
  }, [shouldShow]);

  if (!shouldShow) {
    return null;
  }

  return <Spinner {...props} />;
};
