/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useMemo, useRef } from 'react';
import {
  anchoredWindow,
  type AnchoredWindowAnchor,
  type AnchoredWindowResult,
} from '../utils/anchoredWindow.js';

// 【補足】このファイルの役割: ../utils/anchoredWindow.ts の純粋関数 anchoredWindow()（長い履歴の末尾側だけを
// 表示する「窓」の計算）を React フックとして包み、前回のアンカー（窓の開始位置）を描画をまたいで保持する。
// - 呼び出し元: hooks/useConversationContent.tsx、components/TranscriptHistoryView.tsx。
// - これにより、履歴に 1 件追記されるたびに表示範囲がずれて全行が再描画される、という負荷を避ける。
// - conversationKey（会話の識別子）が変わったら、前の会話のアンカーを使わず窓を最初から計算し直す。
export type HistoryConversationKey = string | number;

export interface UseAnchoredWindowOptions<Item, Key> {
  capacity: number;
  step: number;
  keyOf: (item: Item) => Key;
  enabled?: boolean;
}

interface AnchoredWindowState<Key> {
  conversationKey: HistoryConversationKey;
  anchor: AnchoredWindowAnchor<Key>;
}

/**
 * Keeps an anchored render window stable across appends and resets it when the
 * active conversation or projection identity changes.
 */
// 末尾への追記でも基準位置を固定した描画範囲を保ち、表示中の会話または表示用データの識別子が変わったら範囲をリセットする。
export function useAnchoredWindow<Item, Key>(
  items: readonly Item[],
  conversationKey: HistoryConversationKey,
  options: UseAnchoredWindowOptions<Item, Key>,
): AnchoredWindowResult<Item, Key> {
  const { capacity, step, keyOf, enabled = true } = options;
  // 【補足】アンカーは useState ではなく useRef に保持する。ref の書き換えは再描画を起こさないので、
  // 「前回の結果を次回の計算の入力にする」用途に向いている。
  const stateRef = useRef<AnchoredWindowState<Key>>({
    conversationKey,
    anchor: null,
  });

  const result = useMemo(() => {
    const previous = stateRef.current;
    const sameProjection = Object.is(previous.conversationKey, conversationKey);

    if (!enabled) {
      return { items, startIndex: 0, anchor: null };
    }

    return anchoredWindow(
      items,
      sameProjection ? previous.anchor : null,
      { capacity, step, keyOf },
    );
  }, [
    items,
    conversationKey,
    enabled,
    capacity,
    step,
    keyOf,
  ]);

  // Publish the anchor only after React commits this render. A concurrent
  // render may be abandoned and must not become the next frame's baseline.
  // React がこの描画をコミットしてから基準位置を公開する。
  // 並行描画は破棄されることがあるため、次のフレームの基準にはできない。
  useLayoutEffect(() => {
    stateRef.current = {
      conversationKey,
      anchor: enabled ? result.anchor : null,
    };
  }, [conversationKey, enabled, result.anchor]);

  return result;
}
