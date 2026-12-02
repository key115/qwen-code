/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBundleDir } from './bundlePaths.js';
// 【補足】このファイルの役割: 子プロセスとして任意の JavaScript を実行するときに使う「JS インタープリター」
// （node または bun の実行ファイル）を解決する。スタンドアロン配布物（manifest.json と lib/cli-entry.js を
// 持つアーカイブ）ではその中に同梱されたランタイムを使い、それ以外では process.execPath を使う。
// 主な呼び出し元: packages/core/src/sandbox/file-worker-client.ts、packages/core/src/hooks/hookRunner.ts、
// packages/core/src/code-mode/host-client.ts（getJsInterpreterCommand）、
// packages/core/src/utils/getPty.ts（isBunRuntime）。

/**
 * Runtime boundary helpers for child processes.
 *
 * Two distinct identities get conflated when code reaches for
 * `process.execPath`:
 *
 *  - the **app launcher**: how a subprocess reaches THIS build of the CLI
 *    (the standalone shim `bin/qwen`, the npm bin entry, or
 *    `interpreter cli.js`). It is already published as `QWEN_CODE_CLI` by
 *    `scripts/cli-entry.js` and propagated to shell subprocesses via
 *    `getShellContextEnvVars`.
 *
 *  - the **JS interpreter**: the binary that runs an arbitrary JavaScript
 *    file or `-e` snippet as a child (bundle workers, hook supervisors,
 *    sandbox file workers, the code-mode host). Today that is always the
 *    interpreter running this process, so `process.execPath` happens to be
 *    correct. Under a future compiled-app flavor (`bun build --compile`)
 *    `process.execPath` becomes the application binary, which cannot run
 *    arbitrary JS files — silently reusing it for workers would break every
 *    JS child at once.
 *
 * Spawn sites for arbitrary-JS children must go through
 * {@link getJsInterpreterCommand} instead of reading `process.execPath`
 * directly, so the compiled flavor only has to change the resolution in this
 * one file. Spawn sites that re-invoke the app itself must prefer
 * `QWEN_CODE_CLI` (see the design doc `docs/design/bun-runtime-boundary.md`)
 * and keep `process.execPath` + `process.argv[1]` only as a fallback.
 *
 * 日本語
 * 子プロセスのためのランタイム境界ヘルパー。
 *
 * コードが `process.execPath` に手を伸ばすとき、2 つの異なる「正体」が混同されがちである:
 *
 *  - **アプリのランチャー**: サブプロセスがこのビルドの CLI に到達する方法（スタンドアロンの shim
 *    `bin/qwen`、npm の bin エントリ、または `interpreter cli.js`）。これはすでに `scripts/cli-entry.js` が
 *    `QWEN_CODE_CLI` として公開し、`getShellContextEnvVars` を通じてシェルのサブプロセスに伝播している。
 *
 *  - **JS インタープリター**: 任意の JavaScript ファイルや `-e` のスニペットを子プロセスとして実行する
 *    バイナリ（バンドルのワーカー、フックの監督プロセス、サンドボックスのファイルワーカー、コードモードの
 *    ホスト）。現在は常にこのプロセスを実行しているインタープリターなので、`process.execPath` がたまたま
 *    正しい。将来のコンパイル済みアプリ形態（`bun build --compile`）では `process.execPath` がアプリの
 *    バイナリになり、任意の JS ファイルは実行できない — それをワーカーに黙って使い回すと、すべての
 *    JS の子プロセスが一斉に壊れる。
 *
 * 任意の JS を実行する子プロセスの起動箇所は、`process.execPath` を直接読むのではなく
 * {@link getJsInterpreterCommand} を経由しなければならない。そうすればコンパイル済み形態では
 * このファイル 1 つの解決処理を変えるだけで済む。アプリ自身を再起動する起動箇所は `QWEN_CODE_CLI` を
 * 優先し（設計文書 `docs/design/bun-runtime-boundary.md` 参照）、`process.execPath` + `process.argv[1]` は
 * フォールバックとしてのみ使うこと。
 */

// 【補足】JS ランタイムの種類。Bun は Node.js 互換の別の JavaScript ランタイム。
export type JsRuntime = 'node' | 'bun';

export interface JsInterpreterCommand {
  /** Absolute path of a binary that can run arbitrary JS files. （任意の JS ファイルを実行できるバイナリの絶対パス） */
  command: string;
  /**
   * Runtime metadata; current production callers consume only `command`.
   * Runtime-specific consumer behavior is not implemented here.
   *
   * 日本語
   * ランタイムのメタデータ。現在の本番の呼び出し元は `command` しか使っていない。
   * ランタイム固有の利用側の振る舞いはここでは実装していない。
   */
  runtime: JsRuntime;
}

/**
 * Whether this process itself runs under Bun.
 *
 * Single detection point for runtime gating (renderer selection, PTY
 * availability, Bun-specific feature detection). Kept as a function so tests
 * can document the check in one place.
 *
 * 日本語
 * このプロセス自体が Bun 上で動いているかどうか。
 *
 * ランタイムによる切り替え（レンダラーの選択、PTY の利用可否、Bun 固有の機能検出）のための唯一の
 * 検出箇所。テストが判定内容を 1 か所で記述できるよう関数にしている。
 */
export function isBunRuntime(): boolean {
  return typeof process.versions['bun'] === 'string';
}

// 【補足】スタンドアロン配布物であることを示す目印ファイル（パッケージルートからの相対パス）。
const STANDALONE_ENTRY_MARKER = 'lib/cli-entry.js';

interface StandaloneManifest {
  runtime?: unknown;
  interpreter?: unknown;
}

/**
 * A manifest counts as a standalone runtime manifest only when it is a JSON
 * object whose `runtime` is exactly `'bun'` or `'node'`. Anything else —
 * arrays, primitives, objects with a different or missing `runtime` — is not
 * ours, and the caller falls back to `process.execPath` instead of guessing.
 *
 * 日本語
 * マニフェストがスタンドアロンのランタイムマニフェストとみなされるのは、`runtime` がちょうど
 * `'bun'` か `'node'` である JSON オブジェクトの場合だけ。それ以外 — 配列、プリミティブ、`runtime` が
 * 異なるか欠けているオブジェクト — は自分たちのものではないので、呼び出し元は推測せず
 * `process.execPath` にフォールバックする。
 * 【補足】interpreter フィールドがあれば文字列でなければならない。読み取り・解析の失敗も undefined を返す。
 */
function parseStandaloneManifest(
  manifestPath: string,
): { runtime: JsRuntime; interpreter?: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const manifest = parsed as StandaloneManifest;
  if (manifest.runtime !== 'bun' && manifest.runtime !== 'node') {
    return undefined;
  }
  if (
    manifest.interpreter !== undefined &&
    typeof manifest.interpreter !== 'string'
  ) {
    return undefined;
  }
  return {
    runtime: manifest.runtime,
    interpreter: manifest.interpreter as string | undefined,
  };
}

/**
 * Executable regular file: a directory (or anything non-file) and a missing
 * executable bit on POSIX both reject, so a broken declaration can never
 * reach spawn as EACCES.
 *
 * 日本語
 * 実行可能な通常ファイルか: ディレクトリ（やファイル以外のもの）や、POSIX で実行ビットが無いものは
 * どちらも拒否するので、壊れた宣言が EACCES として spawn まで届くことは決してない。
 */
function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function interpreterPathForRuntime(
  packageRoot: string,
  runtime: JsRuntime,
): string {
  // Layout of the standalone archives (see scripts/create-standalone-package.js):
  // `<root>/manifest.json`, `<root>/bun/bin/bun` or `<root>/node/bin/node`,
  // `<root>/lib/cli-entry.js`.
  // スタンドアロンアーカイブの構成（scripts/create-standalone-package.js 参照）:
  // `<root>/manifest.json`、`<root>/bun/bin/bun` または `<root>/node/bin/node`、`<root>/lib/cli-entry.js`。
  // 【補足】Windows では bin ディレクトリが無く、`<root>/bun/bun.exe` / `<root>/node/node.exe` になる。
  const segments =
    process.platform === 'win32'
      ? { bun: ['bun', 'bun.exe'], node: ['node', 'node.exe'] }
      : { bun: ['bun', 'bin', 'bun'], node: ['node', 'bin', 'node'] };
  return path.join(packageRoot, ...segments[runtime]);
}

// 【補足】解決結果のメモ化（プロセス内で 1 回だけ解決する）。
let cachedInterpreter: JsInterpreterCommand | undefined;

/**
 * Resolves how to spawn an arbitrary-JS child with the runtime this build
 * ships with.
 *
 * Resolution is anchored to the caller's own installation: the only trusted
 * location is the standalone package root — the parent of the caller's
 * bundle directory, holding BOTH a valid `manifest.json` and the standalone
 * entry marker `lib/cli-entry.js`. There is no upward traversal, so an
 * unrelated ancestor `manifest.json` (an npm host project's build manifest,
 * for example) can never be picked up; npm, source and SDK layouts always
 * keep `process.execPath`.
 *
 * Within that trusted root, every declaration is validated before use:
 * `runtime` must be exactly `'bun'` or `'node'`, and the interpreter — the
 * `interpreter` field resolved against the package root (absolute paths are
 * used as-is, without containment), else the standard
 * `bun/bin/bun` / `node/bin/node` location — must be an existing executable
 * regular file. Any invalid or missing declaration falls back to
 * `process.execPath` rather than guessing at another binary.
 *
 * The result is memoized per process: only the first call's `import.meta.url`
 * is used; later caller URLs are ignored. Current production callers share
 * one installation root. Pass the caller URL so chunked bundle layouts
 * resolve like sibling assets on that first call.
 *
 * 日本語
 * このビルドが同梱しているランタイムで、任意の JS を実行する子プロセスをどう起動するかを解決する。
 *
 * 解決は呼び出し元自身のインストールを基準にする: 信頼できる唯一の場所はスタンドアロンパッケージの
 * ルート — 呼び出し元のバンドルディレクトリの親で、有効な `manifest.json` とスタンドアロンのエントリの
 * 目印 `lib/cli-entry.js` の両方を持つもの — だけである。上位ディレクトリへの探索はしないので、無関係な
 * 祖先の `manifest.json`（例えば npm のホストプロジェクトのビルドマニフェスト）を拾うことは決してない。
 * npm・ソース・SDK の構成では常に `process.execPath` のまま。
 *
 * その信頼できるルートの中でも、すべての宣言を使う前に検証する: `runtime` はちょうど `'bun'` か
 * `'node'` でなければならず、インタープリター — パッケージルートを基準に解決した `interpreter`
 * フィールド（絶対パスは包含チェックなしでそのまま使う）、無ければ標準の `bun/bin/bun` /
 * `node/bin/node` の場所 — は存在する実行可能な通常ファイルでなければならない。不正または欠けた宣言は、
 * 別のバイナリを推測するのではなく `process.execPath` にフォールバックする。
 *
 * 結果はプロセスごとにメモ化される: 最初の呼び出しの `import.meta.url` だけが使われ、以降の呼び出し元の
 * URL は無視される。現在の本番の呼び出し元は同じインストールルートを共有している。チャンク分割された
 * バンドル構成でも最初の呼び出しで隣接アセットと同じように解決されるよう、呼び出し元の URL を渡すこと。
 */
export function getJsInterpreterCommand(
  importMetaUrl: string,
): JsInterpreterCommand {
  if (cachedInterpreter) return cachedInterpreter;
  const packageRoot = path.dirname(resolveBundleDir(importMetaUrl));
  const manifestPath = path.join(packageRoot, 'manifest.json');
  const manifest = parseStandaloneManifest(manifestPath);
  if (
    manifest &&
    fs.existsSync(path.join(packageRoot, ...STANDALONE_ENTRY_MARKER.split('/')))
  ) {
    const candidate = manifest.interpreter
      ? path.resolve(packageRoot, manifest.interpreter)
      : interpreterPathForRuntime(packageRoot, manifest.runtime);
    if (isExecutableFile(candidate)) {
      cachedInterpreter = { command: candidate, runtime: manifest.runtime };
      return cachedInterpreter;
    }
  }
  cachedInterpreter = {
    command: process.execPath,
    runtime: isBunRuntime() ? 'bun' : 'node',
  };
  return cachedInterpreter;
}

/**
 * Test-only: clears the memoized interpreter resolution.
 *
 * 日本語
 * テスト専用: メモ化したインタープリターの解決結果を消去する。
 */
export function resetJsInterpreterCacheForTests(): void {
  cachedInterpreter = undefined;
}
