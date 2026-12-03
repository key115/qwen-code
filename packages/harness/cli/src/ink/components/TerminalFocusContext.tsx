/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 端末ウィンドウにフォーカスがあるか（DEC 1004 のフォーカス報告で
// 判定）をコンテキストで配る。状態そのものは ink/terminal-focus-state.ts のモジュール内変数で
// 管理され、ここでは useSyncExternalStore で購読して React に橋渡しする。
// Provider は ink/components/App.tsx、読む側は ink/hooks/use-terminal-focus.ts など
// （ClockContext.tsx はフォーカス喪失時にアニメーションの刻みを間引くのに使う）。
// 関数本体は React Compiler の自動メモ化出力（Box.tsx の補足を参照）。
import { c as _c } from 'react/compiler-runtime';
import { createContext, useSyncExternalStore } from 'react';
import {
  getTerminalFocused,
  getTerminalFocusState,
  subscribeTerminalFocus,
  type TerminalFocusState,
} from '../terminal-focus-state.js';
export type { TerminalFocusState };
export type TerminalFocusContextProps = {
  readonly isTerminalFocused: boolean;
  readonly terminalFocusState: TerminalFocusState;
};
const TerminalFocusContext = createContext<TerminalFocusContextProps>({
  isTerminalFocused: true,
  terminalFocusState: 'unknown',
});

// eslint-disable-next-line custom-rules/no-top-level-side-effects
TerminalFocusContext.displayName = 'TerminalFocusContext';

// Separate component so App.tsx doesn't re-render on focus changes.
// Children are a stable prop reference, so they don't re-render either —
// only components that consume the context will re-render.
// フォーカスが変わっても App.tsx を再描画しないよう、別のコンポーネントにする。
// 子も安定した参照で渡すため再描画されず、コンテキストを使うコンポーネントだけが再描画される。
export function TerminalFocusProvider(t0: any) {
  const $ = _c(6);
  const { children } = t0;
  // 【補足】useSyncExternalStore(subscribe, getSnapshot) は React 外部の状態ストアを購読する
  // 標準フック。ストアの変化時に getSnapshot の値が変わっていれば再描画する。
  const isTerminalFocused = useSyncExternalStore(
    subscribeTerminalFocus,
    getTerminalFocused,
  );
  const terminalFocusState = useSyncExternalStore(
    subscribeTerminalFocus,
    getTerminalFocusState,
  );
  let t1;
  if ($[0] !== isTerminalFocused || $[1] !== terminalFocusState) {
    t1 = {
      isTerminalFocused,
      terminalFocusState,
    };
    $[0] = isTerminalFocused;
    $[1] = terminalFocusState;
    $[2] = t1;
  } else {
    t1 = $[2];
  }
  const value = t1;
  let t2;
  if ($[3] !== children || $[4] !== value) {
    t2 = (
      <TerminalFocusContext.Provider value={value}>
        {children}
      </TerminalFocusContext.Provider>
    );
    $[3] = children;
    $[4] = value;
    $[5] = t2;
  } else {
    t2 = $[5];
  }
  return t2;
}
export default TerminalFocusContext;
