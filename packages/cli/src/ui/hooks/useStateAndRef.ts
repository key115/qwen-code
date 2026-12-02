/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';

// Hook to return state, state setter, and ref to most up-to-date value of state.
// We need this in order to setState and reference the updated state multiple
// times in the same function.
//
// 日本語
// state、state の setter、そして state の最新値を指す ref を返すフック。
// 同じ関数内で setState し、その更新後の値を何度も参照する必要があるためにこれが要る。
//
// 【補足】このファイルの役割: React の useState は setState しても同じレンダリング中の
// 変数 state はすぐには変わらない（次回レンダリングで反映される）。そこで値を ref（useRef）
// にも同時に書き込み、ref.current から常に最新値を読めるようにする。
// - 主な呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts（ストリーミング中の
//   pendingHistoryItem 等、非同期コールバック内で最新値を読みたい状態に使う）。
// - 戻り値はタプル [state, ref, setter]。`as const` によって配列ではなく
//   readonly タプル型として推論され、分割代入で各要素の型が保たれる。
export const useStateAndRef = <
  // Everything but function.
  // 関数以外の型すべて。
  // 【補足】T に関数型を許さないのは、setter に関数を渡すと「更新関数（前の値→新しい値）」
  // として解釈されるため（下の typeof === 'function' 分岐）。関数そのものを state にすると
  // 区別できなくなる。
  T extends object | null | undefined | number | string,
>(
  initialValue: T,
) => {
  const [state, setState] = React.useState<T>(initialValue);
  const ref = React.useRef<T>(initialValue);

  // 【補足】setState と同じシグネチャ（値 or 更新関数）を受ける setter。
  // 更新関数には state ではなく ref.current（最新値）を渡すので、同一関数内で連続して
  // 呼んでも直前の更新結果を基に計算できる。依存配列 [] で参照は不変。
  const setStateInternal = React.useCallback<typeof setState>(
    (newStateOrCallback) => {
      let newValue: T;
      if (typeof newStateOrCallback === 'function') {
        newValue = newStateOrCallback(ref.current);
      } else {
        newValue = newStateOrCallback;
      }
      setState(newValue);
      ref.current = newValue;
    },
    [],
  );

  return [state, ref, setStateInternal] as const;
};
