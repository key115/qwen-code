/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: npm 版 ink 互換の useStdin() フックを提供する。
// StdinContext（components/StdinContext.ts）から公開してよい 3 項目だけを返し、
// エンジン内部のフィールドは隠す。ink/index.ts から 'ink' の useStdin として再エクスポートされ、
// src/ui/contexts/KeypressContext.tsx などが stdin と setRawMode を得るのに使う。
// 内部フィールドが必要な場合は use-stdin-internal.ts の useStdinInternal() を使う。

import { useContext } from 'react';
import StdinContext from '../components/StdinContext.js';

export type StdinProps = {
  /**
   * The stdin stream passed to `render()` in `options.stdin`, or
   * `process.stdin` by default. Useful if your app needs to handle user input.
   */
  // render() の options.stdin に渡す入力ストリーム。
  // 既定は process.stdin。
  // ユーザー入力を扱うアプリで使う。
  readonly stdin: NodeJS.ReadStream;
  /**
   * Ink exposes this function via its own `<StdinContext>` to handle Ctrl+C.
   * Use this instead of `process.stdin.setRawMode`. If the `stdin` stream does
   * not support setRawMode, this function does nothing.
   */
  // Ink が Ctrl+C を処理できるよう、自身の StdinContext でこの関数を提供する。
  // process.stdin.setRawMode の代わりに使う。
  // stdin が setRawMode に対応しない場合は何もしない。
  readonly setRawMode: (value: boolean) => void;
  /**
   * A boolean flag indicating whether the current `stdin` supports
   * `setRawMode`. Useful for graceful fallback in non-TTY environments.
   */
  // 現在の stdin が setRawMode に対応するかを表す真偽値。
  // TTY でない環境でも別の処理に切り替えるために使える。
  readonly isRawModeSupported: boolean;
};

/**
 * Compat shim for ink's `useStdin()` hook.
 *
 * The core engine's `hooks/use-stdin` already reads from `StdinContext`, but it re-exports
 * the full internal context shape (including `internal_eventEmitter`,
 * `internal_exitOnCtrlC`, `internal_querier`) which differs from GMN's ink
 * `StdinContext` shape (Node's `EventEmitter` vs the engine's custom one).
 *
 * This shim exposes only the stable public surface that GMN components depend
 * on: `{ stdin, setRawMode, isRawModeSupported }`.
 */
// useStdin() の互換実装。
// エンジンの hooks/use-stdin も StdinContext を読むが、internal_eventEmitter、internal_exitOnCtrlC、internal_querier など内部構造まで返す。
// GMN 側は Node の EventEmitter、エンジン側は独自の実装で型も異なるため、GMN のコンポーネントが依存する公開値 stdin、setRawMode、isRawModeSupported だけを提供する。
// 【補足】GMN は上流の Gemini CLI（gemini-cli の UI 層）を指すと思われる【推測】。
// 型の互換性を保つため、余分なフィールドを含まない新しいオブジェクトを返している。
const useStdin = (): StdinProps => {
  const { stdin, setRawMode, isRawModeSupported } = useContext(StdinContext);
  return { stdin, setRawMode, isRawModeSupported };
};

export default useStdin;
