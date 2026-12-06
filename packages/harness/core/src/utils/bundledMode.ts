/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Standalone-binary detection utilities.
 *
 * The CLI can be distributed as:
 *  1. A **Bun-compiled** standalone executable (embeddedFiles, /$bunfs/ paths).
 *  2. A **Node SEA** (Single Executable Application) built by build_binary.js.
 *  3. A plain Node.js script (development / npm-installed).
 *
 * Each packaging mode has slightly different runtime behaviour (argv layout,
 * native-module extraction, TTY polyfills, etc.). The helpers below let call
 * sites pick the right granularity:
 *
 *  - `isInBundledMode()`    → Bun-compiled binary only (Bun-specific quirks).
 *  - `isNodeSEA()`          → Node SEA binary only.
 *  - `isStandaloneBinary()` → *any* standalone binary (shared packaging logic).
 *
 * 日本語
 * 単体実行ファイル（スタンドアロンバイナリ）かどうかを判定するユーティリティ。
 *
 * CLI は次の形態で配布されうる:
 *  1. **Bun でコンパイル**した単体実行ファイル（embeddedFiles や /$bunfs/ パスを持つ）。
 *  2. build_binary.js で作る **Node SEA**（Single Executable Application）。
 *  3. 通常の Node.js スクリプト（開発時 / npm インストール）。
 *
 * 配布形態ごとに実行時の挙動が少しずつ異なる（argv の並び、ネイティブモジュールの展開、
 * TTY のポリフィルなど）。以下のヘルパーで呼び出し側が適切な粒度を選べる:
 *
 *  - `isInBundledMode()`    → Bun コンパイル版のみ（Bun 固有の癖への対処）。
 *  - `isNodeSEA()`          → Node SEA 版のみ。
 *  - `isStandaloneBinary()` → いずれかの単体実行ファイル（共通のパッケージング処理）。
 */

// 【補足】このファイルの役割: 実行中のプロセスがどの配布形態かを判定し、形態依存の分岐
// （例: ShellSnapshot.ts が使う ripgrep の埋め込み起動、インストール情報の検出）に使われる。

// Minimal Bun type declarations for bundled-mode detection.
// We don't depend on @types/bun; only the subset used here is declared.
// バンドルモード判定に必要な最小限の Bun 型宣言。
// @types/bun には依存せず、ここで使う部分だけを宣言する。
// 【補足】`declare const` は「実行時にどこかで定義されている」ことをコンパイラに伝えるだけで、JS は生成されない。
// Node で実行するとグローバル Bun は存在しないため、使用前に `typeof Bun !== 'undefined'` で確認している。
declare const Bun:
  | {
      embeddedFiles?: unknown[];
      spawn?: (...args: unknown[]) => unknown;
    }
  | undefined;

/**
 * Detects if the current runtime is Bun.
 * Returns true when:
 * - Running a JS file via the `bun` command
 * - Running a Bun-compiled standalone executable
 *
 * 日本語
 * 現在のランタイムが Bun かどうかを判定する。次の場合に true:
 * - `bun` コマンドで JS ファイルを実行している
 * - Bun でコンパイルした単体実行ファイルを実行している
 */
export function isRunningWithBun(): boolean {
  // https://bun.sh/guides/util/detect-bun
  // （Bun の公式ガイドに従い、process.versions.bun の有無で判定する）
  return process.versions['bun'] !== undefined;
}

/** Bun exposes compiled entry modules through its virtual /$bunfs/ tree. （Bun はコンパイル済みのエントリモジュールを仮想ファイルツリー /$bunfs/ 経由で公開する。そのパスかを判定する） */
export function isBunVirtualPath(value: string | undefined): boolean {
  return value?.startsWith('/$bunfs/') ?? false;
}

/**
 * Detects if running as a Bun-compiled standalone executable.
 *
 * Embedded files are the strongest signal, but a compiled executable can have
 * an empty embedded-file table. In that case Bun still exposes argv[1] through
 * /$bunfs/.
 *
 * 日本語
 * Bun でコンパイルした単体実行ファイルとして動作しているかを判定する。
 *
 * 埋め込みファイル（embeddedFiles）の存在が最も強い手がかりだが、コンパイル済み実行ファイルでも
 * 埋め込みファイルの表が空の場合がある。その場合でも Bun は argv[1] を /$bunfs/ 経由で公開する。
 */
export function isInBundledMode(): boolean {
  return (
    isRunningWithBun() &&
    ((typeof Bun !== 'undefined' &&
      Array.isArray(Bun.embeddedFiles) &&
      Bun.embeddedFiles.length > 0) ||
      isBunVirtualPath(process.argv[1]))
  );
}

/**
 * Detects if running as a Node SEA (Single Executable Application).
 * sea-launch.cjs sets `IS_BINARY=true` before importing the main bundle.
 *
 * 日本語
 * Node SEA（Single Executable Application）として動作しているかを判定する。
 * sea-launch.cjs がメインバンドルを import する前に `IS_BINARY=true` を設定する。
 * 【補足】Bun コンパイル版でも IS_BINARY が設定されうるため、`!isInBundledMode()` で除外している【推測】。
 */
export function isNodeSEA(): boolean {
  return process.env['IS_BINARY'] === 'true' && !isInBundledMode();
}

/**
 * Detects if running as any kind of standalone binary (Bun-compiled or Node SEA).
 * Use this for logic that is common to all packaged distributions (e.g.
 * installation-info detection) rather than Bun-specific quirks.
 *
 * 日本語
 * 何らかの単体実行ファイル（Bun コンパイル版または Node SEA）として動作しているかを判定する。
 * Bun 固有の癖への対処ではなく、すべてのパッケージ配布物に共通の処理（例: インストール情報の検出）で使う。
 */
export function isStandaloneBinary(): boolean {
  return isInBundledMode() || isNodeSEA();
}

// 【補足】配布形態を文字列リテラルのユニオン型で返す（通常の Node スクリプトなら undefined）。
// Java の enum に相当するが、TypeScript では文字列そのものを型として扱える。
export function getBinaryRuntime(): 'bun' | 'node-sea' | undefined {
  if (isInBundledMode()) return 'bun';
  if (isNodeSEA()) return 'node-sea';
  return undefined;
}
