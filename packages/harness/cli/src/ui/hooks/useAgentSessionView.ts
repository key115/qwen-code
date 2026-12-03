/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useReducer, useCallback } from 'react';

// 【補足】このファイルの役割: 画面に並ぶ実行中のサブエージェント／ワークフローの一覧（エージェントセッションレール）の
// 表示状態（折りたたみ／展開、選択中の行、キーボードフォーカス）を useReducer で管理するフック。
// - 呼び出し元: packages/harness/cli/src/ui/components/AgentSessionRail.tsx。
// - 'compact' は折りたたみ表示、'expanded' は展開表示。フォーカスを得ると展開し、外れると折りたたむ。
export type AgentRailMode = 'compact' | 'expanded';

export interface AgentSessionViewState {
  railMode: AgentRailMode;
  selectedIndex: number;
  focused: boolean;
}

// 【補足】アクション一覧（type で判別する判別共用体）。
// MOVE_SELECTION: 選択行を delta だけ上下に動かす（範囲外にははみ出さない）。FOCUS_AT: 指定行を選択してフォーカス。
// EXPAND / FOCUS / BLUR: 展開・フォーカス取得・フォーカス解除。CLAMP: 行数が減ったときに選択位置を範囲内へ戻す。
// itemCount をアクションに含めるのは、リデューサーが行の一覧そのものを知らないため。
type AgentSessionViewAction =
  | { type: 'MOVE_SELECTION'; delta: number; itemCount: number }
  | { type: 'FOCUS_AT'; index: number; itemCount: number }
  | { type: 'EXPAND' }
  | { type: 'FOCUS' }
  | { type: 'BLUR' }
  | { type: 'CLAMP'; itemCount: number };

const initialState: AgentSessionViewState = {
  railMode: 'compact',
  selectedIndex: 0,
  focused: false,
};

// 【補足】状態が変わらないときは同じ state オブジェクトをそのまま返す。React は参照が同じなら
// 再描画を省略できるため、無駄な再描画を防げる（各 case の `? state :` の分岐はそのため）。
function agentSessionViewReducer(
  state: AgentSessionViewState,
  action: AgentSessionViewAction,
): AgentSessionViewState {
  switch (action.type) {
    case 'MOVE_SELECTION': {
      const next = Math.max(
        0,
        Math.min(action.itemCount - 1, state.selectedIndex + action.delta),
      );
      if (next === state.selectedIndex) return state;
      return { ...state, selectedIndex: next, railMode: 'expanded' };
    }
    case 'FOCUS_AT': {
      const selectedIndex = Math.max(
        0,
        Math.min(action.itemCount - 1, action.index),
      );
      if (
        state.focused &&
        state.railMode === 'expanded' &&
        state.selectedIndex === selectedIndex
      ) {
        return state;
      }
      return {
        ...state,
        selectedIndex,
        focused: true,
        railMode: 'expanded',
      };
    }
    case 'EXPAND':
      return state.railMode === 'expanded'
        ? state
        : { ...state, railMode: 'expanded' };
    case 'FOCUS':
      return state.focused
        ? state
        : { ...state, focused: true, railMode: 'expanded' };
    case 'BLUR':
      return state.focused
        ? { ...state, focused: false, railMode: 'compact' }
        : state.railMode === 'compact'
          ? state
          : { ...state, railMode: 'compact' };
    case 'CLAMP': {
      if (action.itemCount === 0) return state;
      const clamped = Math.min(state.selectedIndex, action.itemCount - 1);
      return clamped === state.selectedIndex
        ? state
        : { ...state, selectedIndex: clamped };
    }
    default:
      return state;
  }
}

export function useAgentSessionView() {
  const [state, dispatch] = useReducer(agentSessionViewReducer, initialState);

  const moveSelection = useCallback(
    (delta: number, itemCount: number) =>
      dispatch({ type: 'MOVE_SELECTION', delta, itemCount }),
    [],
  );

  const focusAt = useCallback(
    (index: number, itemCount: number) =>
      dispatch({ type: 'FOCUS_AT', index, itemCount }),
    [],
  );

  const expand = useCallback(() => dispatch({ type: 'EXPAND' }), []);
  const focus = useCallback(() => dispatch({ type: 'FOCUS' }), []);
  const blur = useCallback(() => dispatch({ type: 'BLUR' }), []);

  const clamp = useCallback(
    (itemCount: number) => dispatch({ type: 'CLAMP', itemCount }),
    [],
  );

  return {
    state,
    moveSelection,
    focusAt,
    expand,
    focus,
    blur,
    clamp,
  };
}
