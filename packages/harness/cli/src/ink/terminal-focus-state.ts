/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 端末ウィンドウがフォーカスされているかをモジュール内の状態として保持し、
// React の外からも読めるようにする小さなストア（store）。
// - 書き込み: packages/harness/cli/src/ink/components/App.tsx（端末から届くフォーカス通知 ESC[I / ESC[O を解析して setTerminalFocused()）
// - 読み取り: packages/harness/cli/src/ink/components/TerminalFocusContext.tsx（useSyncExternalStore で購読）
// 【補足】DECSET 1004 は「端末のフォーカスが変わったら通知してほしい」と端末に依頼するモード。
//
// Terminal focus state signal — non-React access to DECSET 1004 focus events.
// 'unknown' is the default for terminals that don't support focus reporting;
// consumers treat 'unknown' identically to 'focused' (no throttling).
// Subscribers are notified synchronously when focus changes, used by
// TerminalFocusProvider to avoid polling.
// DECSET 1004 による端末フォーカスを React の外から参照する通知機構。
// フォーカス通知に非対応の端末は既定で unknown とし、利用側は focused と同じく頻度を制限しない。
// 変化時に同期通知することで TerminalFocusProvider は定期確認を省ける。
export type TerminalFocusState = 'focused' | 'blurred' | 'unknown';

// 【補足】resolvers はフォーカスを失ったときに解決（resolve）する待機中 Promise の resolve 関数の集合。
// 現在のファイルには resolvers に追加する関数が無く、常に空のまま【推測: 上流にあった待機用 API を削った名残】。
// subscribers は useSyncExternalStore に渡す購読コールバックの集合（Set なので同じ関数の二重登録は無視される）。
let focusState: TerminalFocusState = 'unknown';
const resolvers: Set<() => void> = new Set();
const subscribers: Set<() => void> = new Set();

export function setTerminalFocused(v: boolean): void {
  focusState = v ? 'focused' : 'blurred';
  // Notify useSyncExternalStore subscribers
  // useSyncExternalStore の購読者に通知する。
  for (const cb of subscribers) {
    cb();
  }
  if (!v) {
    for (const resolve of resolvers) {
      resolve();
    }
    resolvers.clear();
  }
}

// 【補足】'unknown'（未対応端末や初期状態）は「フォーカスあり」とみなすため、'blurred' 以外は true を返す。
export function getTerminalFocused(): boolean {
  return focusState !== 'blurred';
}

export function getTerminalFocusState(): TerminalFocusState {
  return focusState;
}

// For useSyncExternalStore
// useSyncExternalStore で使う。
// 【補足】React の useSyncExternalStore(subscribe, getSnapshot) の subscribe に渡す関数。
// 戻り値は購読解除関数で、コンポーネントのアンマウント時に React が呼ぶ。
export function subscribeTerminalFocus(cb: () => void): () => void {
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

// 【補足】状態を初期値 'unknown' に戻して購読者へ通知する。主にテストやインスタンス破棄時の後始末用【推測】。
export function resetTerminalFocusState(): void {
  focusState = 'unknown';
  for (const cb of subscribers) {
    cb();
  }
}
