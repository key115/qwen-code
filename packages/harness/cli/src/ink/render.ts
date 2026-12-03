/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

/**
 * GMN render() adapter.
 *
 * Maps GMN's render options (which include GMN-specific extensions like
 * alternateBuffer, terminalBuffer, renderProcess, etc.) to the core ink engine's
 * native RenderOptions (which only has stdout/stdin/stderr/exitOnCtrlC/
 * patchConsole/onFrame).
 *
 * GMN's 200+ files call `render()` from 'ink' — this adapter ensures
 * they all work unchanged.
 */
// GMN の render() アダプター。
// GMN 固有の拡張（alternateBuffer、terminalBuffer、renderProcess など）を含む描画オプションを、
// stdout / stdin / stderr / exitOnCtrlC / patchConsole / onFrame だけを持つコアエンジン本来の RenderOptions に変換する。
// GMN の 200 以上のファイルが 'ink' の render() を呼ぶが、このアダプターでそれらを変更なしで動かせる。

// 【補足】このファイルの役割: npm 版 Ink 互換の render() API を提供する薄い変換層。
// - 主な呼び出し元: src/interactiveCli.tsx（対話モード起動時に `render(<AppWrapper/>, {...})`）。
// - 実処理は root.ts の renderSync()（→ ink.tsx の Ink クラス）に委譲する。
// - index.ts から `render` / `RenderOptions`（= GMNRenderOptions の別名）として公開される。

import type { ReactNode } from 'react';
import {
  renderSync as coreRenderSync,
  type RenderOptions as CoreRenderOptions,
  type Instance as CoreInstance,
} from './root.js';

// 【補足】すべて省略可能（`?:`）なオプション。`NodeJS.WriteStream` は Node.js の型定義にある
// TTY 対応の書き込みストリーム型（process.stdout の型）。
export interface GMNRenderOptions {
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
  stdin?: NodeJS.ReadStream;
  exitOnCtrlC?: boolean;
  patchConsole?: boolean;

  // GMN-specific options — forwarded or silently ignored
  // GMN 固有のオプション。
  // 転送するか、通知せずに無視する。
  isScreenReaderEnabled?: boolean;
  onRender?: (stats: { renderTime: number }) => void;
  alternateBuffer?: boolean;
  debug?: boolean;

  // Deprecated options — core engine supersedes these
  // 非推奨のオプション。
  // コアエンジンの機能がこれらに代わる。
  terminalBuffer?: boolean;
  renderProcess?: boolean;
  incrementalRendering?: boolean;
  standardReactLayoutTiming?: boolean;
}

export type Instance = CoreInstance;

/**
 * Render a React element tree using the core ink engine.
 *
 * Accepts GMN's extended options and maps them to the core engine's native options.
 * Returns an Instance synchronously — callers expect `.unmount()` etc.
 * to be available immediately.
 */
// コアの Ink エンジンで React の要素ツリーを描画する。
// GMN 拡張オプションをエンジンのオプションへ変換し、直ちに unmount() などを呼べるよう Instance を同期的に返す。
export function render(node: ReactNode, options?: GMNRenderOptions): Instance {
  const coreOptions = mapOptions(options);
  const instance = coreRenderSync(node, coreOptions);

  // NOTE: alternateBuffer is handled by the <AlternateScreen> React component
  // in the render tree (see interactiveCli.tsx AppWrapper), NOT here.
  // The component uses useInsertionEffect to enter alt screen synchronously
  // before children paint — matching how the upstream REPL.tsx wraps its content.
  //
  // The process.stdout ↔ Proxy stdout dual-key registration is handled in
  // root.ts renderSync(), BEFORE instance.render(node), so that
  // AlternateScreen's useInsertionEffect can find the Ink instance.
  // alternateBuffer はここではなく描画ツリーの AlternateScreen が扱う（interactiveCli.tsx の AppWrapper）。
  // 上流の REPL.tsx と同様、useInsertionEffect で子の描画前に同期的に代替画面へ入る。
  // process.stdout と Proxy 側の stdout の両方のキーでの登録は root.ts の renderSync() が instance.render(node) より前に行い、AlternateScreen の useInsertionEffect からインスタンスを見つけられるようにする。

  return instance;
}

// 【補足】GMN 形式のオプションからコアが理解する項目だけを抜き出してコピーする。
// 値が指定されたもの（undefined でないもの）だけを設定し、コア側の既定値を壊さない。
function mapOptions(options?: GMNRenderOptions): CoreRenderOptions {
  if (!options) return {};

  const coreOptions: CoreRenderOptions = {};

  if (options.stdout) coreOptions.stdout = options.stdout;
  if (options.stdin) coreOptions.stdin = options.stdin;
  if (options.stderr) coreOptions.stderr = options.stderr;
  if (options.exitOnCtrlC !== undefined)
    coreOptions.exitOnCtrlC = options.exitOnCtrlC;
  if (options.patchConsole !== undefined)
    coreOptions.patchConsole = options.patchConsole;

  // Map GMN's onRender to core engine's onFrame
  // GMN の onRender をコアエンジンの onFrame に対応付ける。
  if (options.onRender) {
    const onRender = options.onRender;
    coreOptions.onFrame = (event) => {
      onRender({ renderTime: event.durationMs });
    };
  }

  // GMN-specific options that core engine handles differently:
  // - alternateBuffer: forwarded via setAltScreenActive() after instance creation
  // - terminalBuffer: deprecated, core engine's in-process double buffering supersedes
  // - renderProcess: deprecated, core engine doesn't use worker processes
  // - incrementalRendering: core engine always does cell-level diff (always "incremental")
  // - standardReactLayoutTiming: core engine uses microtask deferred render by default
  // - isScreenReaderEnabled: TODO wire into AppContext if needed
  // - debug: silently ignored (core engine has its own debug infrastructure)
  // GMN 固有の設定の扱い。
  // alternateBuffer はインスタンス作成後に setAltScreenActive() で渡す。
  // terminalBuffer はプロセス内の二重バッファーに代わり、renderProcess はワーカープロセスを使わないため非推奨。
  // incrementalRendering にかかわらず常にセル単位の差分描画を行う。
  // standardReactLayoutTiming については既定でマイクロタスクに描画を遅らせる。
  // isScreenReaderEnabled は必要になれば AppContext に接続する。
  // debug はエンジンが独自のデバッグ機構を持つため通知せず無視する。
  // 【注意: 実装との差異】上のコメントは alternateBuffer を「setAltScreenActive() で渡す」とするが、
  // 実際にはここでも render() でも転送しておらず、render() 内の NOTE のとおり
  // <AlternateScreen> コンポーネント（components/AlternateScreen.tsx）が setAltScreenActive() を呼ぶ。

  return coreOptions;
}
