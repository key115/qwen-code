/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 「Yoga レイアウト計算の直後」にコンポーネントの計測処理を走らせる
// React フック useAfterLayout と、その実行順序を決める優先度定数 AFTER_LAYOUT_PRIORITY を提供する。
// - 登録先（AfterLayoutRegistry）は layout-effects.ts で実装され、ink.tsx が Ink ルートごとに 1 つ作り、
//   components/App.tsx の AfterLayoutContext.Provider でツリーへ配る。
// - ink.tsx の settleLayoutForFrame() が各フレームで calculateLayout → runPending() を呼ぶ。
// - 主な利用側: ui/components/shared/VirtualizedList.tsx、ui/components/AskUserPreview.tsx、
//   ui/hooks/useFlickerDetector.ts（いずれも描画後の高さを読む処理）。

import { useContext, useLayoutEffect, useRef } from 'react';
import AfterLayoutContext from '../components/AfterLayoutContext.js';

// 【補足】React のテスト補助 act() の中で動いているかを判定する。React Testing Library などが
// globalThis.IS_REACT_ACT_ENVIRONMENT = true を設定する。`as { ... }` は型アサーション（Java のキャストに近いが
// 実行時チェックはない）で、globalThis に存在しないプロパティを型エラーなしで読むために使う。
function isActEnvironment(): boolean {
  return (
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT === true
  );
}

/** Runs before children so a parent's measurement can feed their props. */
// 親の計測結果を子のプロパティに渡せるよう、子より先に実行する。
// 【補足】`as const` を付けると各値がリテラル型（0, 1, 9）かつ readonly になり、定数表として扱える（Java の static final 定数群に近い）。
export const AFTER_LAYOUT_PRIORITY = {
  /** Container geometry that other consumers derive their props from. */
  // 他の利用側がプロパティを求める基になるコンテナの位置と寸法。
  container: 0,
  /** Per-item measurement that depends on container geometry. */
  // コンテナの位置と寸法に依存する、項目ごとの計測。
  items: 1,
  /** Diagnostics — must never influence what the others see. */
  // 診断用。
  // 他の処理から見える値に影響してはならない。
  diagnostics: 9,
} as const;

/**
 * Run `callback` once per frame, after yoga layout, for every frame in which
 * this component committed.
 *
 * Replaces the pattern of a dependency-less `useLayoutEffect` that reads
 * `yogaNode.getComputedHeight()`. That worked only because layout ran inside
 * the reconciler's commit; now layout runs at frame time, so a layout effect
 * would read the previous frame's geometry with no way to notice it changed.
 *
 * State set by the callback is flushed synchronously and, if it dirties the
 * tree, the frame lays out again — so a frame is still painted from converged
 * state, just once per frame instead of once per commit.
 *
 * Outside an Ink root (no registry in context) this falls back to running on
 * every commit, which is the pre-existing behavior.
 */
// このコンポーネントがコミットされたフレームごとに、Yoga のレイアウト後、一度だけ callback を呼ぶ。
// 以前は依存配列のない useLayoutEffect で getComputedHeight() を読めたが、計算がコミット時からフレーム時に移ったため、そこでは前フレームの寸法しか読めず変化にも気づけない。
// コールバックの状態変更は同期反映し、ツリーが変われば同じフレームで再計算する。
// 安定した状態を以前と同様に描きつつ、処理の単位はコミットごとからフレームごとになる。
// Ink ルート外でコンテキストに登録先がない場合は従来どおり各コミットで実行する。
export function useAfterLayout(
  callback: () => void,
  priority: number = AFTER_LAYOUT_PRIORITY.container,
): void {
  const contextRegistry = useContext(AfterLayoutContext);
  // Under `act()`, React routes updates through the act queue instead of
  // flushing them synchronously, so Ink's settle loop cannot bring the tree to
  // a fixed point inside one frame — measurement-driven state would land a
  // frame late and tests would assert against a stale frame. In that
  // environment fall back to a per-commit layout effect, which is exactly the
  // behavior this hook replaced. Test mode also paints synchronously per
  // commit (see reconciler.ts), so layout is already fresh when it runs.
  // act() 内では React が更新を同期反映せず act のキューに入れるため、Ink の収束ループだけでは同じフレーム中に状態を安定させられない。
  // 計測由来の変更が 1 フレーム遅れ、古い表示をテストしてしまう。
  // この環境では、このフックが置き換えた従来の方式であるコミットごとのレイアウトエフェクトに戻す。
  // テストではコミットごとに同期描画するため、計測値もすでに新しいものになっている。
  const registry = isActEnvironment() ? null : contextRegistry;
  // 【補足】最新の callback を ref に毎回入れ直す「最新値 ref」パターン。登録済みの関数（stable）は
  // 変えずに、呼ばれたときは常に最新のクロージャーを実行できる。
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  // Stable identity so the registry can key on it across renders.
  // 描画が変わっても登録先が同じキーを使えるよう、参照を一定にする。
  const stableRef = useRef<() => void>(undefined);
  // 【補足】`??=` は左辺が null/undefined のときだけ代入する（初回描画時に 1 度だけ関数を作る）。
  stableRef.current ??= () => callbackRef.current();
  const stable = stableRef.current;

  // 【補足】マウント時（および registry / priority 変更時）に登録し、戻り値の解除関数を
  // React がアンマウント時のクリーンアップとして呼ぶ。登録直後は pending: true なので初回レイアウトで実行される。
  useLayoutEffect(() => {
    if (!registry) return undefined;
    return registry.register(stable, priority);
  }, [registry, stable, priority]);

  // No dependency array: every commit of this component arms the callback for
  // the next layout, mirroring the per-commit effect this replaces.
  // 依存配列を設けず、このコンポーネントの各コミットで次のレイアウトのコールバックを予約する。
  // 従来のコミットごとのエフェクトに合わせるため。
  useLayoutEffect(() => {
    if (registry) {
      registry.markPending(stable);
    } else {
      stable();
    }
  });
}
