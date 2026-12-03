/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 標準入力まわりの機能を子コンポーネントへ配る React コンテキスト。
// Provider は ink/components/App.tsx。公開用の読み口は compat/use-stdin.ts の useStdin()、
// 内部用は compat/use-stdin-internal.ts の useStdinInternal()、さらに 'ink' から
// InternalStdinContext として直接エクスポートされ、src/ui/contexts/KeypressContext.tsx や
// MouseContext.tsx が internal_eventEmitter（解析済みキー入力の 'input' イベント）を購読する。

import { createContext } from 'react';
import { EventEmitter } from '../events/emitter.js';
import type { TerminalQuerier } from '../terminal-querier.js';

export type Props = {
  /**
   * Stdin stream passed to `render()` in `options.stdin` or `process.stdin` by default. Useful if your app needs to handle user input.
   */
  // render() の options.stdin で渡した入力ストリーム。
  // 既定は process.stdin。
  // ユーザー入力を扱うときに使う。
  readonly stdin: NodeJS.ReadStream;

  /**
   * Ink exposes this function via own `<StdinContext>` to be able to handle Ctrl+C, that's why you should use Ink's `setRawMode` instead of `process.stdin.setRawMode`.
   * If the `stdin` stream passed to Ink does not support setRawMode, this function does nothing.
   */
  // Ink が自身の StdinContext で Ctrl+C を処理できるよう、process.stdin.setRawMode の代わりに Ink の setRawMode を使う。
  // 渡した stdin が raw モードに対応しなければ何もしない。
  readonly setRawMode: (value: boolean) => void;

  /**
   * A boolean flag determining if the current `stdin` supports `setRawMode`. A component using `setRawMode` might want to use `isRawModeSupported` to nicely fall back in environments where raw mode is not supported.
   */
  // 現在の stdin が setRawMode に対応するかを示す真偽値。
  // 非対応の環境に合わせるため、setRawMode を使うコンポーネントは isRawModeSupported を確認できる。
  readonly isRawModeSupported: boolean;

  // 【補足】internal_exitOnCtrlC: true なら Ctrl+C で Ink がアプリを終了する（render() のオプション由来）。
  // internal_eventEmitter: App.tsx が stdin を読んで解析したキー入力を 'input' イベントとして配信する
  // 独自の EventEmitter（events/emitter.ts。Node の EventEmitter とは別実装）。
  readonly internal_exitOnCtrlC: boolean;

  readonly internal_eventEmitter: EventEmitter;

  /** Query the terminal and await responses (DECRQM, OSC 11, etc.).
   *  Null only in the never-reached default context value. */
  // 端末に問い合わせて DECRQM や OSC 11 などの応答を待つ。
  // null なのは実際には使われないコンテキストの既定値だけ。
  readonly internal_querier: TerminalQuerier | null;
};

/**
 * `StdinContext` is a React context, which exposes input stream.
 */
// 入力ストリームを公開する React コンテキスト。

// 【補足】既定値は Provider の外で使われたときの保険で、実際の値は App.tsx が設定する。
const StdinContext = createContext<Props>({
  stdin: process.stdin,

  internal_eventEmitter: new EventEmitter(),
  setRawMode() {},
  isRawModeSupported: false,

  internal_exitOnCtrlC: true,
  internal_querier: null,
});

// eslint-disable-next-line custom-rules/no-top-level-side-effects
StdinContext.displayName = 'InternalStdinContext';

export default StdinContext;
