/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  createContext,
  useContext,
  useState,
  useCallback,
  useMemo,
  useRef,
  useEffect,
} from 'react';

// 【補足】このファイルの役割: 「表示しきれず切り詰められた（オーバーフローした）領域」の ID 集合を共有する Context。
// MaxSizedBox.tsx などが内容が収まらないときに addOverflowingId() で登録し、
// ShowMoreLines.tsx などがその集合を見て「Ctrl+O で全文表示」といった案内を出す。
// Provider は interactiveCli.tsx で配置される。
// 状態（State）と操作（Actions）を別の Context に分けているのは、操作だけ使うコンポーネントが
// 集合の変化のたびに再描画されないようにするため。どちらも Provider 外では undefined を返す。
export interface OverflowState {
  overflowingIds: ReadonlySet<string>;
}

export interface OverflowActions {
  addOverflowingId: (id: string) => void;
  removeOverflowingId: (id: string) => void;
  reset: () => void;
}

const OverflowStateContext = createContext<OverflowState | undefined>(
  undefined,
);

const OverflowActionsContext = createContext<OverflowActions | undefined>(
  undefined,
);

export const useOverflowState = (): OverflowState | undefined =>
  useContext(OverflowStateContext);

export const useOverflowActions = (): OverflowActions | undefined =>
  useContext(OverflowActionsContext);

export const OverflowProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [overflowingIds, setOverflowingIds] = useState(new Set<string>());

  /**
   * We use a ref to track the current set of overflowing IDs and a timeout to
   * batch updates to the next tick. This prevents infinite render loops (layout
   * oscillation) where showing an overflow hint causes a layout shift that
   * hides the hint, which then restores the layout and shows the hint again.
   */
  // 現在オーバーフローしている ID の集合を ref で追跡し、タイムアウトで更新を次のティックにまとめる。
  // ヒントを表示するとレイアウトがずれてヒントが隠れ、元のレイアウトに戻ると再表示される、という無限描画を防ぐ。
  const idsRef = useRef(new Set<string>());
  const timeoutRef = useRef<NodeJS.Timeout | null>(null);

  const syncState = useCallback(() => {
    if (timeoutRef.current) return;

    // Use a microtask to batch updates and break synchronous recursive loops.
    // This prevents "Maximum update depth exceeded" errors during layout shifts.
    // マイクロタスクで更新をまとめ、同期的な再帰を断ち切る。
    // レイアウトがずれた際の「Maximum update depth exceeded」エラーを防ぐ。
    // 【注意: 実装との差異】上のコメントは「マイクロタスク（microtask）」と書いているが、実装は setTimeout(…, 0) で、
    // これはマイクロタスクではなくマクロタスク（タイマー）として次のイベントループ周回で実行される。
    // いずれにせよ「同期的な再帰を断ち切り、複数の更新を 1 回にまとめる」という目的は果たしている。
    // timeoutRef が null でない間（予約済みの間）は新たに予約しないので、短時間の追加・削除は 1 回の state 更新になる。
    timeoutRef.current = setTimeout(() => {
      timeoutRef.current = null;
      setOverflowingIds((prevIds) => {
        // Optimization: only update state if the set has actually changed
        // 集合が実際に変化したときだけ状態を更新する。
        if (
          prevIds.size === idsRef.current.size &&
          [...prevIds].every((id) => idsRef.current.has(id))
        ) {
          return prevIds;
        }
        return new Set(idsRef.current);
      });
    }, 0);
  }, []);

  // 【補足】アンマウント時に予約済みのタイマーを取り消す（消えたコンポーネントの state 更新を防ぐ）。
  useEffect(
    () => () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    },
    [],
  );

  const addOverflowingId = useCallback(
    (id: string) => {
      if (!idsRef.current.has(id)) {
        idsRef.current.add(id);
        syncState();
      }
    },
    [syncState],
  );

  const removeOverflowingId = useCallback(
    (id: string) => {
      if (idsRef.current.has(id)) {
        idsRef.current.delete(id);
        syncState();
      }
    },
    [syncState],
  );

  const reset = useCallback(() => {
    if (idsRef.current.size > 0) {
      idsRef.current.clear();
      syncState();
    }
  }, [syncState]);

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
      reset,
    }),
    [addOverflowingId, removeOverflowingId, reset],
  );

  return (
    <OverflowStateContext.Provider value={stateValue}>
      <OverflowActionsContext.Provider value={actionsValue}>
        {children}
      </OverflowActionsContext.Provider>
    </OverflowStateContext.Provider>
  );
};
