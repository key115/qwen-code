/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { createContext } from 'react';

// 【補足】このファイルの役割: 標準出力ストリームを React コンテキストで配る互換実装。
// ink/components/App.tsx が Provider で実際の stdout と write 関数を供給し、
// ink/components/AlternateScreen.tsx や useStdout フック（compat/use-stdout.ts）が useContext で読む。
// React のコンテキストは、props を経由せずに深い子コンポーネントへ値を渡す仕組み（DI コンテナーに近い役割）。

export type Props = {
  /**
   * Stdout stream passed to `render()` in `options.stdout` or `process.stdout`
   * by default.
   */
  // render() の options.stdout に渡した標準出力ストリーム。
  // 既定は process.stdout。
  readonly stdout: NodeJS.WriteStream;
  /**
   * Write any string to stdout while preserving Ink's output. Useful for
   * displaying external information outside of Ink's rendering.
   */
  // Ink の出力を維持しながら標準出力に任意の文字列を書く。
  // Ink の描画範囲外に外部情報を表示するときに使う。
  readonly write: (data: string) => void;
};

/**
 * `StdoutContext` is a React context that exposes the stdout stream.
 *
 * This is a compat shim: the ink engine does not provide a StdoutContext, so
 * we create one here with sensible defaults (process.stdout). The
 * `useStdout` hook reads from this context.
 *
 * If you need to supply a custom stdout stream, wrap your tree with
 * `<StdoutContext.Provider value={{ stdout, write }}>`.
 */
// stdout ストリームを公開する React コンテキスト。
// Ink エンジン自体は StdoutContext を提供しないので、process.stdout を既定とする互換実装を用意し、useStdout がこの値を読む。
// 独自のストリームは、その stdout と write を指定した StdoutContext.Provider でツリーを囲んで渡す。
const StdoutContext = createContext<Props>({
  stdout: process.stdout,
  write: (data: string) => {
    process.stdout.write(data);
  },
});

// 【補足】displayName は React DevTools 等での表示名。動作には影響しない。
StdoutContext.displayName = 'InternalStdoutContext';

export default StdoutContext;
