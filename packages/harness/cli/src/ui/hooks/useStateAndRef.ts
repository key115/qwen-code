/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';

// Hook to return state, state setter, and ref to most up-to-date value of state.
// We need this in order to setState and reference the updated state multiple
// times in the same function.
// 状態、状態の setter、常に最新の状態を指す ref を返すフック。
// 同じ関数内で setState と更新後の状態の参照を複数回行うために必要。
// 【補足】このファイルの役割: 上記フックの定義のみ。呼び出し元は ui/hooks/useRuntimeProjection.ts。
// React の useState は、setState した直後でも同じ関数内では古い値しか読めない（次の描画で反映される）。
// そこで値を ref にも同時に書き込み、ref.current から即座に最新値を読めるようにしている。
// 戻り値は [state（描画用の値）, ref（最新値の参照）, setter] の 3 要素タプル。
// `as const` は配列を「長さと各要素の型が固定された読み取り専用タプル」として型推論させる指定。
export const useStateAndRef = <
  // Everything but function.
  // 関数以外のすべての値。
  // 【補足】関数を除外するのは、setter が「関数を渡されたら更新関数として呼ぶ」仕様なので、
  // 関数そのものを状態として保存できないため。
  T extends object | null | undefined | number | string | boolean,
>(
  initialValue: T,
) => {
  const [state, setState] = React.useState<T>(initialValue);
  const ref = React.useRef<T>(initialValue);

  // 【補足】React の setState と同じ使い方（値、または「前の値 → 新しい値」の関数）ができる setter を作る。
  // 関数が渡されたときは ref.current（常に最新の値）を前の値として渡すので、同じ関数内で連続して呼んでも正しく積み上がる。
  // useCallback の依存配列が [] なので、この setter は描画をまたいで同じ関数のまま（依存値に入れても再実行を招かない）。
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
