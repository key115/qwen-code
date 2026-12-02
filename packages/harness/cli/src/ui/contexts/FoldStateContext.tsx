/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  createContext,
  useContext,
  useCallback,
  useState,
  useMemo,
} from 'react';
import { FoldLevel, getNextFoldLevel } from '../constants/messageLayout.js';

// ---------------------------------------------------------------------------
// Context value
// ---------------------------------------------------------------------------
// コンテキストが提供する値。

export interface FoldStateContextValue {
  /** Current global fold level applied to all tool groups without an override. */
  // 個別指定のないすべてのツールグループに適用する、現在の共通の折りたたみ段階。
  globalFoldLevel: FoldLevel;

  /**
   * Cycle through fold levels according to FOLD_CYCLE_MODE in messageLayout.ts.
   * 2-level: FullyExpanded(2) ↔ GroupExpandedToolCollapsed(1)
   * 3-level: FullyExpanded(2) → GroupCollapsed(0) → GroupExpandedToolCollapsed(1) → FullyExpanded(2)
   */
  // messageLayout.ts の FOLD_CYCLE_MODE に従って折りたたみ状態を切り替える。
  // 2 段階では FullyExpanded（2）と GroupExpandedToolCollapsed（1）を往復する。
  // 3 段階では FullyExpanded（2）、GroupCollapsed（0）、GroupExpandedToolCollapsed（1）の順に巡って最初に戻る。
  cycleFoldLevel: () => void;

  /** Set the fold level for a specific tool group, overriding the global level. */
  // 特定のツールグループに限り、共通設定に優先する折りたたみ段階を設定する。
  setGroupFold: (groupId: string, level: FoldLevel) => void;

  /** Clear a per-group override so the group follows the global level again. */
  // グループの個別指定を消し、再び共通設定に従わせる。
  clearGroupFold: (groupId: string) => void;

  /**
   * Get the effective fold level for a tool group.
   * Returns the per-group override if set, otherwise the global level.
   */
  // グループの実際の折りたたみ段階を返す。
  // 個別指定があればそれを、なければ共通の段階を使う。
  getEffectiveFoldLevel: (groupId: string) => FoldLevel;

  // -------------------------------------------------------------------------
  // Backward-compatibility derived values
  // -------------------------------------------------------------------------
  // 後方互換のため、現在の状態から求める値。

  /**
   * Equivalent to the old `constrainHeight` boolean.
   * true when globalFoldLevel !== FullyExpanded (i.e. content should be height-constrained).
   */
  // 従来の真偽値 constrainHeight に対応する。
  // 共通設定が FullyExpanded 以外で、内容の高さを制限するときに true。
  constrainHeight: boolean;

  /**
   * Backward-compatible per-tool expansion check.
   * A tool call is "expanded" when the effective fold level for its group is FullyExpanded
   * AND it has been individually expanded, OR when globalFoldLevel is FullyExpanded.
   *
   * During the migration period this delegates to the legacy expandedTools set
   * when fold level is FullyExpanded, preserving per-tool toggle behavior.
   */
  // 互換性を維持するためのツールごとの展開判定。
  // グループの実際の段階が FullyExpanded で個別にも展開されている場合、または共通設定が FullyExpanded の場合に、ツール呼び出しを「展開」とみなす。
  // 移行中は FullyExpanded で従来の expandedTools 集合に判定を委ね、ツール単位の切り替え動作を維持する。
  isExpanded: (callId: string) => boolean;

  /**
   * Toggle expansion for a single tool call (legacy compat).
   * Only meaningful when effective fold level is FullyExpanded.
   */
  // 一つのツール呼び出しの展開状態を切り替える互換用の操作。
  // 実際の段階が FullyExpanded のときだけ意味を持つ。
  toggleExpansion: (callId: string) => void;

  /**
   * Toggle expansion for all given tool call IDs (legacy compat).
   */
  // 指定されたすべてのツール呼び出し ID の展開状態を切り替える互換用の操作。
  toggleAllExpansion: (callIds: string[]) => void;

  /**
   * Reset fold state to constrained mode.
   * Called on new turn submission (handleFinalSubmit) to collapse everything.
   */
  // 折りたたみ状態を高さ制限ありのモードに戻す。
  // 新しいターンを送信する handleFinalSubmit から呼び、すべて折りたたむ。
  resetToConstrained: () => void;
}

const FoldStateContext = createContext<FoldStateContextValue | null>(null);

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------
// コンテキストのプロバイダー。

interface FoldStateProviderProps {
  children: React.ReactNode;
  /** Override the initial fold level (default: GroupExpandedToolCollapsed). Useful for tests. */
  // 初期の折りたたみ段階を上書きする。
  // 既定は GroupExpandedToolCollapsed。
  // テストで指定できる。
  initialFoldLevel?: FoldLevel;
}

export const FoldStateProvider: React.FC<FoldStateProviderProps> = ({
  children,
  initialFoldLevel,
}) => {
  // Global fold level — default GroupExpandedToolCollapsed (constrainHeight=true).
  // This matches the old behavior where tool heights are limited and tools are collapsed by default.
  // 共通の折りたたみ段階の既定値は GroupExpandedToolCollapsed（constrainHeight=true）。
  // ツールの高さを制限し、既定で折りたたむ従来の動作に合わせる。
  const [globalFoldLevel, setGlobalFoldLevel] = useState<FoldLevel>(
    initialFoldLevel ?? FoldLevel.GroupExpandedToolCollapsed,
  );

  // Per-group overrides
  // グループごとの個別指定。
  const [groupOverrides, setGroupOverrides] = useState<Map<string, FoldLevel>>(
    () => new Map(),
  );

  // Legacy per-tool expansion set (compat bridge)
  // 互換性を保つために使う、展開済みの個々のツールの従来の集合。
  const [expandedTools, setExpandedTools] = useState<Set<string>>(
    () => new Set(),
  );

  // --- Actions ---
  // 状態を変更する操作。

  const cycleFoldLevel = useCallback(() => {
    setGlobalFoldLevel((prev) => getNextFoldLevel(prev));
    // Clear per-group overrides on global cycle so all groups follow the new level
    // 共通の段階を切り替えたら個別指定を消し、全グループに新しい段階を適用する。
    setGroupOverrides(new Map());
  }, []);

  const setGroupFold = useCallback((groupId: string, level: FoldLevel) => {
    setGroupOverrides((prev) => {
      const next = new Map(prev);
      next.set(groupId, level);
      return next;
    });
  }, []);

  const clearGroupFold = useCallback((groupId: string) => {
    setGroupOverrides((prev) => {
      const next = new Map(prev);
      next.delete(groupId);
      return next;
    });
  }, []);

  const getEffectiveFoldLevel = useCallback(
    (groupId: string): FoldLevel =>
      groupOverrides.get(groupId) ?? globalFoldLevel,
    [groupOverrides, globalFoldLevel],
  );

  // --- Backward compat derived values ---
  // 後方互換のために算出する値。

  const constrainHeight = globalFoldLevel !== FoldLevel.FullyExpanded;

  const isExpanded = useCallback(
    (callId: string): boolean => {
      // When globally expanded, defer to per-tool toggles (legacy behavior)
      // 共通設定が展開の場合は、従来どおりツールごとの切り替えに従う。
      if (globalFoldLevel === FoldLevel.FullyExpanded) {
        return expandedTools.has(callId);
      }
      // When not fully expanded, tools are never individually expanded
      // 全展開の段階でない間は、個々のツールを展開しない。
      return false;
    },
    [globalFoldLevel, expandedTools],
  );

  const toggleExpansion = useCallback((callId: string) => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      if (next.has(callId)) {
        next.delete(callId);
      } else {
        next.add(callId);
      }
      return next;
    });
  }, []);

  const toggleAllExpansion = useCallback((callIds: string[]) => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      const anyCollapsed = callIds.some((id) => !next.has(id));
      if (anyCollapsed) {
        callIds.forEach((id) => next.add(id));
      } else {
        callIds.forEach((id) => next.delete(id));
      }
      return next;
    });
  }, []);

  const resetToConstrained = useCallback(() => {
    setGlobalFoldLevel(FoldLevel.GroupExpandedToolCollapsed);
    setGroupOverrides(new Map());
  }, []);

  // --- Context value ---
  // コンテキストが提供する値。

  const value = useMemo<FoldStateContextValue>(
    () => ({
      globalFoldLevel,
      cycleFoldLevel,
      setGroupFold,
      clearGroupFold,
      getEffectiveFoldLevel,
      constrainHeight,
      isExpanded,
      toggleExpansion,
      toggleAllExpansion,
      resetToConstrained,
    }),
    [
      globalFoldLevel,
      cycleFoldLevel,
      setGroupFold,
      clearGroupFold,
      getEffectiveFoldLevel,
      constrainHeight,
      isExpanded,
      toggleExpansion,
      toggleAllExpansion,
      resetToConstrained,
    ],
  );

  return (
    <FoldStateContext.Provider value={value}>
      {children}
    </FoldStateContext.Provider>
  );
};

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------
// 折りたたみ状態を利用するフック。

export function useFoldState(): FoldStateContextValue {
  const context = useContext(FoldStateContext);
  if (!context) {
    throw new Error('useFoldState must be used within a FoldStateProvider');
  }
  return context;
}
