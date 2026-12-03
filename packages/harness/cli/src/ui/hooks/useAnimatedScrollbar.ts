/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useLayoutEffect, useRef, useCallback } from 'react';
import { theme, getThemeType } from '../semantic-colors.js';
import { useThemeRevision } from './useThemeRevision.js';
import { interpolateColor } from '../themes/color-utils.js';
import { debugState } from '../debug.js';

// 【補足】このファイルの役割: スクロール可能な領域のスクロールバーを、スクロールやフォーカス取得のときに
// 一時的に目立つ色にし、しばらくして元の暗い色に戻す（フェードイン → 表示維持 → フェードアウト）アニメーション用フック。
// - 呼び出し元: components/shared/Scrollable.tsx、components/shared/ScrollableList.tsx。
// - 戻り値: scrollbarColor（現在の色）、flashScrollbar（手動で光らせる）、scrollByWithAnimation（スクロール＋光らせる）。
// - アニメーションは setInterval で約 33ms（約 30fps）ごとに色を補間（interpolateColor）して state を更新する方式。
// - テスト環境や ANSI テーマ（色の補間ができない基本 16 色）ではアニメーションせず、即座に通常色にする。
export function useAnimatedScrollbar(
  isFocused: boolean,
  scrollBy: (delta: number) => void,
) {
  const themeRevision = useThemeRevision();
  const [scrollbarColor, setScrollbarColor] = useState(theme.ui.dark);
  const colorRef = useRef(scrollbarColor);
  colorRef.current = scrollbarColor;

  // 【補足】タイマーの ID や「アニメーション中か」は描画に影響しないので ref に保持する。
  // debugState.debugNumAnimatedComponents は、アニメーション中のコンポーネント数を数えるデバッグ用カウンター。
  const animationFrame = useRef<NodeJS.Timeout | null>(null);
  const timeout = useRef<NodeJS.Timeout | null>(null);
  const isAnimatingRef = useRef(false);

  // 【補足】実行中のアニメーション（インターバル・タイムアウト）をすべて止める。新しいアニメーションを始める前や
  // アンマウント時に呼び、タイマーが残って state 更新が続くのを防ぐ。
  const cleanup = useCallback(() => {
    if (isAnimatingRef.current) {
      debugState.debugNumAnimatedComponents--;
      isAnimatingRef.current = false;
    }
    if (animationFrame.current) {
      clearInterval(animationFrame.current);
      animationFrame.current = null;
    }
    if (timeout.current) {
      clearTimeout(timeout.current);
      timeout.current = null;
    }
  }, []);

  const flashScrollbar = useCallback(() => {
    cleanup();
    debugState.debugNumAnimatedComponents++;
    isAnimatingRef.current = true;

    const isTest =
      typeof process !== 'undefined' && process.env['NODE_ENV'] === 'test';
    const fadeInDuration = isTest ? 0 : 200;
    const visibleDuration = isTest ? 0 : 1000;
    const fadeOutDuration = isTest ? 0 : 300;

    const focusedColor = theme.text.secondary;
    const unfocusedColor = theme.ui.dark;
    const startColor = colorRef.current;

    if (!focusedColor || !unfocusedColor) {
      return;
    }

    if (isTest || getThemeType() === 'ansi') {
      setScrollbarColor(unfocusedColor);
      cleanup();
      return;
    }

    // Phase 1: Fade In
    // 第 1 段階。
    // 徐々に表示する。
    let start = Date.now();
    const animateFadeIn = () => {
      if (!isAnimatingRef.current) return;

      const elapsed = Date.now() - start;
      const progress = Math.max(0, Math.min(elapsed / fadeInDuration, 1));

      setScrollbarColor(interpolateColor(startColor, focusedColor, progress));

      if (progress === 1) {
        if (animationFrame.current) {
          clearInterval(animationFrame.current);
          animationFrame.current = null;
        }

        // Phase 2: Wait
        // 第 2 段階。
        // 待機する。
        timeout.current = setTimeout(() => {
          // Phase 3: Fade Out
          // 第 3 段階。
          // 徐々に消す。
          start = Date.now();
          const animateFadeOut = () => {
            if (!isAnimatingRef.current) return;

            const elapsed = Date.now() - start;
            const progress = Math.max(
              0,
              Math.min(elapsed / fadeOutDuration, 1),
            );
            setScrollbarColor(
              interpolateColor(focusedColor, unfocusedColor, progress),
            );

            if (progress === 1) {
              cleanup();
            }
          };

          animationFrame.current = setInterval(animateFadeOut, 33);
        }, visibleDuration);
      }
    };

    animationFrame.current = setInterval(animateFadeIn, 33);
  }, [cleanup]);

  // Cancel animations holding old colors without changing focus or scroll position.
  // フォーカスやスクロール位置を変えずに、以前の色を保持しているアニメーションを取り消す。
  useLayoutEffect(() => {
    cleanup();
    colorRef.current = theme.ui.dark;
    setScrollbarColor(theme.ui.dark);
    return cleanup;
  }, [themeRevision, cleanup]);

  // 【補足】フォーカスが「外れていた → 得た」に変わった瞬間だけ光らせ、「得ていた → 外れた」ら即座に通常色に戻す。
  // 前回の値を ref に保持して比較することで、変化のタイミングを検出している。
  const wasFocused = useRef(isFocused);
  useLayoutEffect(() => {
    if (isFocused && !wasFocused.current) {
      flashScrollbar();
    } else if (!isFocused && wasFocused.current) {
      cleanup();
      setScrollbarColor(theme.ui.dark);
    }
    wasFocused.current = isFocused;
    return cleanup;
  }, [isFocused, flashScrollbar, cleanup]);

  const scrollByWithAnimation = useCallback(
    (delta: number) => {
      scrollBy(delta);
      flashScrollbar();
    },
    [scrollBy, flashScrollbar],
  );

  return { scrollbarColor, flashScrollbar, scrollByWithAnimation };
}
