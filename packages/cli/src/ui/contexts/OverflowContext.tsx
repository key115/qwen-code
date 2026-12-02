/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「高さ制限で切り詰められた（はみ出した）表示領域」の ID 集合を
// React Context で共有する。
// - 書き込み側: components/shared/MaxSizedBox.tsx が useOverflowActions() で
//   自分がはみ出したら addOverflowingId、収まったら / アンマウント時に removeOverflowingId する。
// - 読み取り側: components/ShowMoreLines.tsx が useOverflowState() で集合が空でないかを見て
//   「Press ctrl-s to show more lines」のヒントを出すかを決める。
// - Provider は components/MainContent.tsx が履歴領域ごとに <OverflowProvider> で包む。
// 状態（State）と操作（Actions）を別 Context に分けているのは、操作関数しか使わない
// MaxSizedBox が集合の変化のたびに再レンダリングされないようにするため。

import type React from 'react';
import {
  createContext,
  useContext,
  useState,
  useCallback,
  useMemo,
} from 'react';

// 【補足】ReadonlySet は読み取り専用ビューの型（Java の Collections.unmodifiableSet に近いが、
// コンパイル時の型チェックのみで実行時の保護はない）。
interface OverflowState {
  overflowingIds: ReadonlySet<string>;
}

interface OverflowActions {
  addOverflowingId: (id: string) => void;
  removeOverflowingId: (id: string) => void;
}

const OverflowStateContext = createContext<OverflowState | undefined>(
  undefined,
);

const OverflowActionsContext = createContext<OverflowActions | undefined>(
  undefined,
);

// 【補足】Provider の外で呼ぶと undefined を返す（例外は投げない）。呼び出し側は
// `useOverflowActions() || {}` のように未提供を許容する前提で使っている。
export const useOverflowState = (): OverflowState | undefined =>
  useContext(OverflowStateContext);

export const useOverflowActions = (): OverflowActions | undefined =>
  useContext(OverflowActionsContext);

export const OverflowProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [overflowingIds, setOverflowingIds] = useState(new Set<string>());

  // 【補足】React の state は不変（immutable）として扱う必要があるため、変更時は新しい Set を作る。
  // 既に含まれている（または含まれていない）場合は同じ参照を返し、無駄な再レンダリングを防ぐ。
  // useCallback(..., []) で関数の参照を固定し、actionsValue の useMemo が再計算されないようにしている。
  const addOverflowingId = useCallback((id: string) => {
    setOverflowingIds((prevIds) => {
      if (prevIds.has(id)) {
        return prevIds;
      }
      const newIds = new Set(prevIds);
      newIds.add(id);
      return newIds;
    });
  }, []);

  const removeOverflowingId = useCallback((id: string) => {
    setOverflowingIds((prevIds) => {
      if (!prevIds.has(id)) {
        return prevIds;
      }
      const newIds = new Set(prevIds);
      newIds.delete(id);
      return newIds;
    });
  }, []);

  const stateValue = useMemo(
    () => ({
      overflowingIds,
    }),
    [overflowingIds],
  );

  const actionsValue = useMemo(
    () => ({
      addOverflowingId,
      removeOverflowingId,
    }),
    [addOverflowingId, removeOverflowingId],
  );

  return (
    <OverflowStateContext.Provider value={stateValue}>
      <OverflowActionsContext.Provider value={actionsValue}>
        {children}
      </OverflowActionsContext.Provider>
    </OverflowStateContext.Provider>
  );
};
