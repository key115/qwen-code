/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: ink の内部フック useStdinInternal() を定義する。
// StdinContext（components/StdinContext.ts）の値のうち、公開版 useStdin()（use-stdin.ts）が
// 隠している internal_eventEmitter・internal_querier も含めて返す。
// ink/index.ts から 'ink' として再エクスポートされ、src/ui/contexts/TerminalContext.tsx が
// internal_querier（端末への問い合わせ用）を取り出すのに使っている。

import { useContext } from 'react';
import StdinContext from '../components/StdinContext.js';
import type { EventEmitter } from '../events/emitter.js';
import type { TerminalQuerier } from '../terminal-querier.js';

// 【補足】`readonly` は再代入不可のプロパティ（Java の final フィールドに近い）。
// NodeJS.ReadStream は Node.js の標準入力ストリームの型。
export type StdinInternalProps = {
  readonly stdin: NodeJS.ReadStream;
  readonly setRawMode: (value: boolean) => void;
  readonly isRawModeSupported: boolean;
  readonly internal_eventEmitter: EventEmitter;
  readonly internal_querier: TerminalQuerier | null;
};

/**
 * Internal hook that exposes the full StdinContext including `internal_eventEmitter`.
 *
 * This exists because `useStdin()` (the public compat shim) intentionally strips
 * internal fields. KeypressContext needs `internal_eventEmitter` to subscribe
 * to parsed key events from the engine's App component.
 *
 * IMPORTANT: This MUST be imported from `'ink'` (the barrel), never via a direct
 * relative path to ink internals. In test environments, vitest's module aliasing
 * can cause direct relative imports to resolve to a different module instance
 * than the one used by App's StdinContext.Provider, breaking context propagation.
 */
// internal_eventEmitter を含む StdinContext 全体を公開する内部フック。
// 公開版 useStdin() は意図的に内部フィールドを除くため、KeypressContext がエンジンの App から解析済みキーイベントを購読するのに使う。
// インポートは必ず ink の集約モジュールから行う。
// テストの Vitest の別名解決では、内部への直接の相対パスは App の StdinContext.Provider とは別のモジュールインスタンスを指すことがあり、コンテキストが伝わらない。
// 【注意: 実装との差異】英語コメントは KeypressContext がこのフックを使うと書いているが、
// 現在の src/ui/contexts/KeypressContext.tsx は 'ink' の InternalStdinContext を useContext で
// 直接読んでおり、このフックの利用箇所は src/ui/contexts/TerminalContext.tsx のみである。
// 【補足】React のフック（hook）は関数コンポーネント内でのみ呼べる関数。useContext は
// 上位の <StdinContext.Provider>（components/App.tsx が設定）の値を読む。
// 分割代入で必要なフィールドだけ取り出し、新しいオブジェクトとして返している。
const useStdinInternal = (): StdinInternalProps => {
  const {
    stdin,
    setRawMode,
    isRawModeSupported,
    internal_eventEmitter,
    internal_querier,
  } = useContext(StdinContext);
  return {
    stdin,
    setRawMode,
    isRawModeSupported,
    internal_eventEmitter,
    internal_querier,
  };
};

export { useStdinInternal };
