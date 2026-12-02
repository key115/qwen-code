/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorMessage } from './errors.js';
import { isBunRuntime } from './runtime-info.js';

// 【補足】このファイルの役割: 疑似端末（PTY: pseudo-terminal）のネイティブ実装を動的に読み込む。
// PTY を使うと、シェルコマンドを「本物の端末」上で実行しているように見せられ、色付き出力や対話的プログラムが動く。
// 候補は Node 実行時なら @lydell/node-pty → node-pty の順、Bun 実行時なら自前の bun-pty.ts（qwen-bun-pty）。
// どれも読み込めない場合は null となり、呼び出し側は child_process ベースの実行にフォールバックする。
// 呼び出し元:
// - packages/core/src/services/shellExecutionService.ts: getPty()（シェルツールの実行）
// - packages/core/src/services/web-terminal-registry.ts、packages/cli/src/agent-view/pty-host.ts: loadPty()（失敗理由が必要な箇所）

// 【補足】読み込んだ PTY バックエンドのモジュール本体と、その識別名。null は「利用可能な PTY 無し」。
// name はリテラル型のユニオン（'a' | 'b' | 'c'）で、これ以外の文字列は型エラーになる（Java の enum に近い使い方）。
// 型定義内の eslint-disable は module を any 型にするためのもの（バックエンドごとに API の型が異なるため）。
export type PtyImplementation = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  module: any;
  name: 'lydell-node-pty' | 'node-pty' | 'qwen-bun-pty';
} | null;

// 【補足】起動済み PTY プロセスに対して呼び出し側が使う最小限のインターフェース。
// onData で端末出力を受け取り、onExit で終了コード／シグナルを受け取り、kill で終了させる（いずれもコールバック登録型）。
export interface PtyProcess {
  readonly pid: number;
  onData(callback: (data: string) => void): void;
  onExit(callback: (e: { exitCode: number; signal?: number }) => void): void;
  kill(signal?: string): void;
}

export interface PtyLoadResult {
  /** The loaded backend, or null when this call found none. （読み込まれたバックエンド。この呼び出しで見つからなければ null） */
  impl: PtyImplementation;
  /**
   * Why THIS call found no backend, or null when one loaded. A backend that is
   * installed but cannot be loaded — a prebuild whose native module fails to
   * dlopen, e.g. an OS signature refusal or a host glibc older than the one it
   * was built against — collapses to `impl: null` exactly like an absent one,
   * so the reason travels on the result itself (#11872). It deliberately is
   * not module state: every call would have to share it, and a concurrent
   * caller could then overwrite the reason before this caller reads it.
   * loadPty() never rejects.
   *
   * 日本語
   * 「この」呼び出しでバックエンドが見つからなかった理由。読み込めた場合は null。
   * インストールはされているが読み込めないバックエンド――ネイティブモジュールの dlopen に失敗する
   * プリビルド（例: OS の署名検証による拒否や、ビルド時より古いホストの glibc）――は、存在しない場合と
   * まったく同じく `impl: null` に縮退してしまうため、理由は結果オブジェクト自体に載せて運ぶ（#11872）。
   * 意図的にモジュールの状態（グローバル変数）にはしていない: そうすると全呼び出しで共有することになり、
   * 並行する別の呼び出し側が、この呼び出し側が読む前に理由を上書きしてしまい得るからである。
   * loadPty() が reject（Promise の失敗）することは決してない。
   */
  loadError: string | null;
}

/**
 * Resolve a PTY backend, reporting on the returned value why this call found
 * none. Callers that must tell the user *why* PTY support is missing use this;
 * callers that only need the backend use getPty().
 *
 * 日本語
 * PTY バックエンドを解決し、見つからなかった場合はその理由を戻り値で報告する。
 * PTY サポートが無い「理由」をユーザーに伝える必要がある呼び出し側はこれを使い、
 * バックエンドだけが必要な呼び出し側は getPty() を使う。
 * 【補足】解決の順序:
 * 1. Bun 実行時: Windows なら即座に null（未対応）。それ以外は ./bun-pty.js を読み込み、loadAddon() で
 *    ネイティブアドオンが実際にロードできるか確認する。
 * 2. Node 実行時: @lydell/node-pty を import し、失敗したら node-pty を試す。両方失敗したら
 *    2 つのエラーメッセージを '; ' で連結して loadError に入れる。
 * 呼び出しごとに毎回 import を試みる（結果のキャッシュはこの関数では行わない。Node の import 自体はモジュールキャッシュされる）。
 */
export const loadPty = async (): Promise<PtyLoadResult> => {
  // @lydell/node-pty's wrapper feeds the master fd through a `tty.ReadStream`,
  // which Bun destroys on the first EAGAIN — the child then runs on with no
  // output ever arriving. Under Bun, drive the same pinned native addon
  // through the thin backend in bun-pty.ts instead; the Node path is untouched.
  //
  // 日本語
  // @lydell/node-pty のラッパーはマスター側のファイルディスクリプタ（fd）を `tty.ReadStream` 経由で読むが、
  // Bun は最初の EAGAIN（一時的に読めない状態）でそのストリームを破棄してしまう――すると子プロセスは
  // 動き続けるのに出力が一切届かなくなる。そのため Bun 上では、同じバージョン固定のネイティブアドオンを
  // bun-pty.ts の薄いバックエンド経由で駆動する。Node 側の経路には手を加えていない。
  if (isBunRuntime()) {
    if (process.platform === 'win32') {
      return {
        impl: null,
        loadError:
          'the PTY backend is not yet available under the Bun runtime on Windows; use the Node runtime',
      };
    }
    try {
      const module = await import('./bun-pty.js');
      // The import alone proves nothing: the addon is loaded by path from
      // the platform package, so probe it here and let a missing prebuild
      // degrade to null like the Node arm's import-time failure.
      // import しただけでは何も証明されない: アドオンはプラットフォーム別パッケージからパス指定で
      // 読み込まれるので、ここで試しに読み込み、プリビルドが無い場合は Node 側の import 時失敗と同様に
      // null へ縮退させる。
      module.loadAddon();
      return { impl: { module, name: 'qwen-bun-pty' }, loadError: null };
    } catch (error) {
      return { impl: null, loadError: getErrorMessage(error) };
    }
  }

  // 【補足】モジュール名を一度変数に入れてから import() しているのは、esbuild 等のバンドラーが静的解析で
  // この任意依存（ネイティブモジュール）をバンドルに取り込もうとしたり、未インストール時にビルドエラーにしたり
  // しないようにするためと思われる【推測】。import() は Promise を返す動的インポート（ESM）。
  try {
    const lydell = '@lydell/node-pty';
    const module = await import(lydell);
    return { impl: { module, name: 'lydell-node-pty' }, loadError: null };
  } catch (lydellError) {
    try {
      const nodePty = 'node-pty';
      const module = await import(nodePty);
      return { impl: { module, name: 'node-pty' }, loadError: null };
    } catch (nodePtyError) {
      return {
        impl: null,
        loadError: [lydellError, nodePtyError]
          .map((error) => getErrorMessage(error))
          .join('; '),
      };
    }
  }
};

// getPty() must keep RESOLVING null and keep the `PtyImplementation` return
// type: ShellExecutionService turns a rejection into a thrown error, which
// would replace today's graceful childProcessFallback. Callers that need the
// reason load via loadPty() instead.
//
// 日本語
// getPty() は今後も null で「resolve（成功）」し続け、`PtyImplementation` という戻り値型を保たなければならない:
// ShellExecutionService は reject を例外送出に変えてしまうため、現在の穏当な childProcessFallback
// （child_process による代替実行）が置き換わってしまう。理由が必要な呼び出し側は代わりに loadPty() で読み込む。
export const getPty = async (): Promise<PtyImplementation> =>
  (await loadPty()).impl;
