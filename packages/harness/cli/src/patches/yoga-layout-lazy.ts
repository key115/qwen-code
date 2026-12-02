/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * yoga-layout lazy initialization shim (TLA-free).
 *
 * This replaces yoga-layout's index.js which has a top-level await:
 *   const Yoga = wrapAssembly(await loadYoga());
 *
 * That TLA forces esbuild to use async module wrappers, and combined with
 * circular dependencies in the codebase, creates unresolvable deadlocks.
 *
 * This shim imports loadYoga and wrapAssembly from relative paths that
 * resolve to the actual yoga-layout node_modules dist files. Since those
 * files have NO top-level await, the entire bundle becomes TLA-free.
 */
// yoga-layout の遅延初期化用の互換層。トップレベルの await は使わない。
// トップレベルの await がある yoga-layout の index.js を置き換える。
// その await があると esbuild が非同期モジュールのラッパーを生成し、
// コード内の循環依存と組み合わさって解消不能なデッドロックが発生する。
// この互換層は node_modules の yoga-layout の dist に
// ある実ファイルを相対パスで参照し、loadYoga と wrapAssembly を読み込む。
// これらのファイルにはトップレベルの await がないため、バンドル全体からも除ける。

// Use relative paths from this file to the yoga-layout dist files.
// This avoids triggering the esbuild alias (which intercepts 'yoga-layout/...')
// Path: patches/ -> ../../.. -> cli/src -> ../../.. -> cli -> ../.. -> packages -> .. -> repo root -> node_modules/yoga-layout/dist/...
// Actually we use a simpler approach: an esbuild plugin resolves these.
// このファイルから yoga-layout の dist ファイルへの相対パスを使う。
// 'yoga-layout/...' を横取りする esbuild のエイリアスを経由しないため。パスの対応：patches/
// → ../../.. → cli/src → ../../.. → cli → ../.. → packages → .. → リポジトリルート → node_modules/yoga-layout/dist/...
// 実際はより簡単な方法として esbuild プラグインでパスを解決する。

// @ts-expect-error: resolved by esbuild plugin.
import loadYogaFactory from '#yoga-wasm-loader';
// @ts-expect-error: resolved by esbuild plugin.
import wrapAssembly from '#yoga-wrap-assembly';
// @ts-expect-error: resolved by esbuild plugin.
export {
  Align,
  BoxSizing,
  Dimension,
  Direction,
  Display,
  Edge,
  Errata,
  ExperimentalFeature,
  FlexDirection,
  Gutter,
  Justify,
  LogLevel,
  MeasureMode,
  NodeType,
  Overflow,
  PositionType,
  Unit,
  Wrap,
} from '#yoga-enums';

// Re-export Node type
// Node 型を再エクスポートする。
export type { Node } from '#yoga-wrap-assembly';

// --- Eager but non-blocking init ---
// --- すぐに開始し、他の処理は待たせない初期化 ---

type YogaRuntime = Record<PropertyKey, unknown> & {
  ensureYogaLoaded?: typeof ensureYogaLoaded;
};

const loadYoga = loadYogaFactory as () => Promise<unknown>;
const wrapYogaAssembly = wrapAssembly as (lib: unknown) => YogaRuntime;

let yogaInstance: YogaRuntime | null = null;

// Start loading immediately (fire-and-forget at module level, no await)
// モジュールの読み込み時に await せず、直ちに読み込みを始める。
const ready: Promise<void> = (async () => {
  const lib = await loadYoga();
  yogaInstance = wrapYogaAssembly(lib);
})();

/**
 * Ensure yoga WASM is fully loaded. Must be awaited before using Yoga.
 * Safe to call multiple times (idempotent).
 */
// Yoga の WASM が読み込みを完了したことを確認する。Yoga を使う前に必ずこの処理の完了を待つ。
// 何度呼び出しても結果は同じ。
export async function ensureYogaLoaded(): Promise<void> {
  await ready;
}

/**
 * Synchronous Yoga access. Throws if WASM hasn't finished loading.
 */
// Yoga を同期的に取得する。WASM の読み込みが終わっていなければ例外を投げる。
function getYoga(): YogaRuntime {
  if (!yogaInstance) {
    throw new Error(
      '[yoga-layout-lazy] Yoga WASM not yet loaded. ' +
        'Call await ensureYogaLoaded() before creating layout nodes.',
    );
  }
  return yogaInstance;
}

// Proxy that delegates to the loaded Yoga instance
// 読み込み済みの Yoga インスタンスへ処理を委譲するプロキシ。
const Yoga: YogaRuntime = new Proxy<Record<PropertyKey, unknown>>(
  {},
  {
    get(_target, prop): unknown {
      if (prop === 'then') return undefined; // Not a thenable （thenable として扱わない。）
      if (prop === Symbol.toPrimitive) return undefined;
      // Expose ensureYogaLoaded directly on the Proxy so yoga.ts can call
      // (Yoga as any).ensureYogaLoaded() without triggering getYoga() (which
      // would throw because yogaInstance is null before loading completes).
      // プロキシ上に ensureYogaLoaded を直接公開する。yoga.ts が
      // (Yoga as any).ensureYogaLoaded() を呼んだとき、読み込み前で
      // yogaInstance が null の getYoga() を通って例外になるのを防ぐ。
      if (prop === 'ensureYogaLoaded') return ensureYogaLoaded;
      return getYoga()[prop];
    },
  },
);

// eslint-disable-next-line import/no-default-export
export default Yoga;
