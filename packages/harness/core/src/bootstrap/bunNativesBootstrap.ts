/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Extracts embedded native modules out of a Bun-compiled binary so that
 * dlopen can load them.
 *
 * Background: `bun build --compile` embeds files imported via
 * `with { type: 'file' }` into the binary's /$bunfs/ virtual FS. Bun transparently
 * extracts those files when `Bun.spawn()` executes them, but `require('.node')`
 * ends up calling `dlopen()`, which is a libc-level call that doesn't know
 * about /$bunfs/ — it wants a real path. So we mirror the embedded native
 * tree out to disk before anything tries to require sharp or node-pty.
 *
 * This module must be imported as the FIRST import of the CLI entry
 * (packages/cli/index.ts). It's a no-op outside Bun-compiled mode.
 *
 * 日本語
 * Bun でコンパイルされたバイナリに埋め込まれたネイティブモジュールを取り出し（展開し）、
 * dlopen で読み込めるようにする。
 *
 * 背景: `bun build --compile` は `with { type: 'file' }` で import されたファイルを、バイナリ内の
 * /$bunfs/ 仮想ファイルシステムに埋め込む。`Bun.spawn()` でそれらを実行する場合は Bun が透過的に
 * 展開してくれるが、`require('.node')` は最終的に `dlopen()` を呼ぶ。dlopen は libc レベルの呼び出しで
 * /$bunfs/ を知らず、実在するパスを要求する。そこで、何かが sharp や node-pty を require しようとする前に、
 * 埋め込まれたネイティブのツリーをディスクへ複製する。
 *
 * このモジュールは CLI エントリ（packages/cli/index.ts）の「最初の」import として読み込まなければならない。
 * Bun コンパイルモード以外では何もしない。
 *
 * 【注意: 実装との差異】実際に import しているのは packages/harness/core/index.ts の先頭
 * （`import './src/bootstrap/bunNativesBootstrap.js'`）で、packages/cli/index.ts ではない。
 * core/index.ts 側のコメントに「esbuild の SEA バンドルのためにここへ移した」旨が書かれている。
 */

// 【補足】このファイルの役割: import した時点で（ファイル末尾のトップレベル処理により）以下を実行する副作用モジュール。
// 1. sanitizeBunArgv(): Bun が process.argv に混入させる NODE_OPTIONS 由来の引数を除去
// 2. polyfillIsTTY(): 単一バイナリで欠落する isTTY を補完
// 3. extractAndHook(): 埋め込みネイティブを tmpdir へ展開し、Node の require 解決をフック
// 公開関数: getBunNativesRuntimeDir()（utils/ripgrep.ts, services/terminal/terminalPtyProcess.ts が使用）、
// repairBunNativesRuntime()（utils/imageReader.ts、packages/harness/cli/src/ui/utils/macosClipboardImage.ts 等が使用）、
// ensureNativesExtracted()（テスト用に公開）。
// 埋め込みファイルの一覧 EMBEDDED_NATIVES はビルド時に生成される generated/embedded-natives-bun.ts から来る。

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';

import { BRAND_CLI_BIN, BRAND_LEGACY_ENV_PREFIX } from '../config/brand.js';
import { EMBEDDED_NATIVES } from '../generated/embedded-natives-bun.js';
import { isInBundledMode, isStandaloneBinary } from '../utils/bundledMode.js';
import { BUN_NATIVE_EXTRACTION_FAILURE_MARKER } from './bunNativesConstants.js';

// External debugging switch; see BRAND_LEGACY_ENV_PREFIX.
// 外部から設定するデバッグ用スイッチ（環境変数名）。接頭辞は BRAND_LEGACY_ENV_PREFIX を参照。
const ENV_DEBUG_NATIVES = `${BRAND_LEGACY_ENV_PREFIX}DEBUG_NATIVES`;

/**
 * Marker written at the root of a fully-extracted runtime dir. Its content is
 * the extraction key — if the key matches on next startup we skip re-extraction.
 * We use a content-derived key (hash of the embedded manifest) so a new binary
 * build always invalidates the cache, even within the same CLI_VERSION.
 *
 * 日本語
 * 展開が完了したランタイムディレクトリの直下に書き込む目印ファイル。中身は展開キーで、
 * 次回起動時にキーが一致すれば再展開を省略する。キーには内容から導出した値（埋め込みマニフェストのハッシュ）を
 * 使うので、CLI_VERSION が同じでも新しくビルドしたバイナリなら必ずキャッシュが無効になる。
 */
const READY_MARKER = '.ready';

// 【補足】ディレクトリ名に使えるよう、英数字・ドット・ハイフン以外を '_' に置き換える。
function getSafeName(name: string): string {
  return (name || 'unknown').toString().replace(/[^a-zA-Z0-9.-]/g, '_');
}

function computeExtractionKey(): string {
  // Hash the set of (relKey, mode) tuples plus the embedded file path. The
  // path is a /$bunfs/... string that Bun generates deterministically from
  // the binary's content hash — so two distinct builds produce different
  // keys even if the source files were identical.
  // (relKey, mode) の組の集合と、埋め込みファイルのパスをハッシュ化する。パスは Bun がバイナリの
  // 内容ハッシュから決定的に生成する /$bunfs/... 形式の文字列なので、ソースファイルが同一でも
  // 別々のビルドなら異なるキーになる。
  // 【補足】キーはソートして順序を固定し、SHA-256 の先頭 16 文字（16 進）だけを使う。
  const hash = createHash('sha256');
  const keys = Object.keys(EMBEDDED_NATIVES).sort();
  for (const key of keys) {
    const entry = EMBEDDED_NATIVES[key];
    hash.update(`${key}\0${entry.path}\0${entry.mode}\n`);
  }
  return hash.digest('hex').slice(0, 16);
}

// 【補足】展開先が安全か検査する: ディレクトリであること、所有者が自分（uid 一致）であること、
// POSIX ではパーミッションが 0700（本人のみ読み書き実行可）であること。
// 共有の tmpdir に置くため、他ユーザーが仕込んだ .node（ネイティブコード）を読み込まされる攻撃を防ぐ目的。
function isSecureDir(dir: string, expectedUid: number | 'unknown'): boolean {
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) return false;
    if (expectedUid !== 'unknown' && st.uid !== expectedUid) return false;
    // Windows mode bits are unreliable; only enforce 0700 on POSIX.
    // Windows のモードビットは当てにならないので、0700 の強制は POSIX のみで行う。
    if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function extractAll(runtimeDir: string, key: string): void {
  // Extract into a pid-scoped temp dir first, then rename atomically onto the
  // real location. If two processes race, the loser's rename fails and it
  // falls through to reuse the winner's tree. Any other failure propagates to
  // ensureNativesExtracted, which retries with backoff and finally falls back
  // to a process-private directory.
  // まず pid 付きの一時ディレクトリに展開し、それを本来の場所へアトミックに rename する。
  // 2 つのプロセスが競合した場合、負けた側の rename は失敗し、勝った側のツリーを再利用する経路へ進む。
  // それ以外の失敗は ensureNativesExtracted へ伝播し、そこでバックオフ付きの再試行を行い、
  // 最終的にはプロセス専用のディレクトリへフォールバックする。
  const tmpBase = path.dirname(runtimeDir);
  const setupDir = path.join(
    tmpBase,
    `.setup-${path.basename(runtimeDir)}-${process.pid}-${Date.now()}`,
  );

  mkdirSync(setupDir, { recursive: true, mode: 0o700 });
  try {
    // Keys in EMBEDDED_NATIVES already include their runtime-root-relative
    // prefix (node_modules/... for sharp/pty; vendor/... for ripgrep), so we
    // write directly under setupDir without further namespacing.
    // EMBEDDED_NATIVES のキーには、ランタイムのルートからの相対パス接頭辞
    // （sharp/pty なら node_modules/...、ripgrep なら vendor/...）が既に含まれているので、
    // それ以上名前空間を足さずに setupDir の直下へそのまま書き込む。
    for (const [relKey, entry] of Object.entries(EMBEDDED_NATIVES)) {
      const destPath = path.join(setupDir, relKey);
      mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
      // readFileSync on a /$bunfs/ path returns a Buffer backed by the
      // embedded blob. On darwin/linux we chmod to preserve the exec bit so
      // spawn-helper, vendor rg, and any .so/.dylib/.node file retain mode.
      // /$bunfs/ のパスに対する readFileSync は、埋め込みデータを元にした Buffer を返す。
      // darwin/linux では実行ビットを保つため chmod し、spawn-helper、同梱の rg、
      // .so/.dylib/.node ファイルがパーミッションを維持できるようにする。
      // 【補足】writeFileSync の mode は umask の影響を受けるので、明示的に chmodSync し直している【推測】。
      const buf = readFileSync(entry.path);
      writeFileSync(destPath, buf, { mode: entry.mode });
      if (process.platform !== 'win32') {
        chmodSync(destPath, entry.mode);
      }
    }
    writeFileSync(path.join(setupDir, READY_MARKER), key, { mode: 0o600 });

    try {
      renameSync(setupDir, runtimeDir);
    } catch (err) {
      // Another process likely got there first; if their tree matches our
      // expected key we happily use it. Otherwise re-throw.
      // おそらく別プロセスが先に展開を終えている。そのツリーが期待するキーと一致すれば
      // それを使い、そうでなければ例外を再送出する。
      const readyPath = path.join(runtimeDir, READY_MARKER);
      if (existsSync(readyPath) && safeReadText(readyPath) === key) {
        rmSync(setupDir, { recursive: true, force: true });
        return;
      }
      throw err;
    }
  } catch (err) {
    try {
      rmSync(setupDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
      // ベストエフォートの後片付け（失敗しても無視する）
    }
    throw err;
  }
}

// 【補足】ファイルを UTF-8 で読み、失敗（存在しない等）なら例外ではなく null を返す。
function safeReadText(p: string): string | null {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/**
 * The extraction root currently in use by this process (set once
 * extractAndHook / repairBunNativesRuntime succeeds). May differ from
 * getBunNativesRuntimeDir() when extraction fell back to a pid-scoped dir.
 *
 * 日本語
 * このプロセスが現在使っている展開先のルート（extractAndHook / repairBunNativesRuntime が成功した時点で設定）。
 * 展開が pid 付きディレクトリへフォールバックした場合は、getBunNativesRuntimeDir() の値と異なることがある。
 * 【補足】モジュールスコープの可変変数（Java でいう static フィールド）。
 */
let activeNativesDir: string | null = null;

/**
 * True when `dir` still holds a complete extraction for `key`: ownership and
 * permissions are intact, the ready marker matches, and every embedded file
 * is still present on disk. OS temp cleaners (e.g. macOS dirhelper purging
 * /var/folders by access time) can delete individual files while leaving the
 * directory and the marker behind, so checking the marker alone is not enough.
 *
 * 日本語
 * `dir` に `key` 用の完全な展開結果がまだ残っていれば true。具体的には、所有者とパーミッションが正しく、
 * 準備完了マーカーが一致し、埋め込みファイルがすべてディスク上に存在すること。
 * OS の一時ファイル掃除（例: macOS の dirhelper がアクセス時刻を基準に /var/folders を削除する）は、
 * ディレクトリとマーカーを残したまま個々のファイルだけを消すことがあるので、マーカーだけの確認では不十分。
 */
function isNativesTreeIntact(
  dir: string,
  uid: number | 'unknown',
  key: string,
): boolean {
  if (!isSecureDir(dir, uid)) return false;
  if (safeReadText(path.join(dir, READY_MARKER)) !== key) return false;
  for (const relKey of Object.keys(EMBEDDED_NATIVES)) {
    if (!existsSync(path.join(dir, relKey))) return false;
  }
  return true;
}

/**
 * Directly resolve a bare specifier against the extracted node_modules tree,
 * implementing the subset of Node resolution we need (main / exports-field
 * with a string target / literal subpath fallback). Returns an absolute path
 * or null if nothing matched.
 *
 * We hand-roll this instead of delegating to require.resolve because Bun's
 * compiled-binary resolver loses the anchor-path context we tried to feed it
 * via createRequire — every attempt returned "from ''". The requests we need
 * to handle are narrow and deterministic (a few package families, no
 * conditional exports used by their native loaders), so the mini-resolver is
 * simpler than fighting Bun's internals.
 *
 * 日本語
 * ベアスペシファイア（例: '@img/sharp-darwin-arm64/sharp.node' のようなパッケージ名始まりの指定）を、
 * 展開済みの node_modules ツリーに対して直接解決する。必要な範囲の Node のモジュール解決
 * （main / 文字列ターゲットの exports フィールド / サブパスそのままのフォールバック）だけを実装する。
 * 絶対パスを返し、何も一致しなければ null を返す。
 *
 * require.resolve に任せずに自前実装しているのは、Bun のコンパイル済みバイナリのリゾルバーが、
 * createRequire で渡そうとした起点パスの情報を失ってしまうため（何を試しても "from ''" になった）。
 * 扱う必要のある要求は限定的かつ決定的（少数のパッケージ群で、ネイティブローダーは条件付き exports を
 * 使わない）なので、Bun の内部と格闘するよりミニリゾルバーを書くほうが単純である。
 */
function resolveEmbeddedModule(
  request: string,
  nodeModulesRoot: string,
): string | null {
  const fsMod = createRequire(import.meta.url)(
    'node:fs',
  ) as typeof import('node:fs');

  // 【補足】スコープ付きパッケージ（@scope/name/...）は先頭 2 要素、通常は先頭 1 要素がパッケージ名で、残りがサブパス。
  const parts = request.split('/');
  let pkgName: string;
  let subpath: string | undefined;
  if (request.startsWith('@')) {
    if (parts.length < 2) return null;
    pkgName = `${parts[0]}/${parts[1]}`;
    subpath = parts.slice(2).join('/') || undefined;
  } else {
    pkgName = parts[0];
    subpath = parts.slice(1).join('/') || undefined;
  }

  const pkgDir = path.join(nodeModulesRoot, pkgName);
  if (!fsMod.existsSync(pkgDir)) return null;

  let pkgJson: {
    main?: string;
    exports?: Record<string, string | Record<string, string>>;
  } = {};
  try {
    pkgJson = JSON.parse(
      fsMod.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'),
    );
  } catch {
    // non-fatal; fall through
    // 致命的ではないので、そのまま次の処理へ進む
  }

  if (!subpath) {
    const main = pkgJson.main || 'index.js';
    const target = path.join(pkgDir, main);
    return fsMod.existsSync(target) ? target : null;
  }

  // Exports-field resolution: sharp-darwin-arm64 exports `"./sharp.node":
  // "./lib/sharp-darwin-arm64.node"`. Only handle string targets — none of
  // our embedded packages use conditional maps.
  // exports フィールドによる解決: 例えば sharp-darwin-arm64 は `"./sharp.node": "./lib/sharp-darwin-arm64.node"` を
  // export している。文字列ターゲットだけを扱う（埋め込んでいるパッケージはどれも条件付きマップを使わない）。
  if (pkgJson.exports && typeof pkgJson.exports === 'object') {
    const exportKey = `./${subpath}`;
    const entry = pkgJson.exports[exportKey];
    if (typeof entry === 'string') {
      const target = path.join(pkgDir, entry);
      if (fsMod.existsSync(target)) return target;
    }
  }

  // Literal subpath + extension probing for the few cases the exports field
  // doesn't cover (e.g. node-pty's `require('...spawn-helper')`).
  // exports フィールドでカバーされない少数のケース（例: node-pty の `require('...spawn-helper')`）のために、
  // サブパスそのままと、拡張子を補ったパスを順に試す。
  const direct = path.join(pkgDir, subpath);
  if (fsMod.existsSync(direct) && fsMod.statSync(direct).isFile()) {
    return direct;
  }
  for (const ext of ['.js', '.json', '.node']) {
    const withExt = direct + ext;
    if (fsMod.existsSync(withExt)) return withExt;
  }
  return null;
}

// 【補足】展開済み node_modules を Node のモジュール解決に組み込む。手順:
// 1. NODE_PATH の先頭に展開先を追加し、Module._initPaths() で検索パスを再計算させる
// 2. Node の内部 API Module._resolveFilename をモンキーパッチ（実行時に差し替え）し、
//    ネイティブを含む特定スコープ（@img/ 等）の要求だけ resolveEmbeddedModule() で解決する
// 3. それ以外や解決失敗時は元の _resolveFilename に委譲する
// 内部 API なので型定義が無く、@ts-expect-error で型エラーを抑制している。
function hookResolver(extractedNodeModules: string): void {
  const debug = !!process.env[ENV_DEBUG_NATIVES];
  const log = (m: string) => {
    if (debug) process.stderr.write(`[natives-debug] ${m}\n`);
  };
  process.env['NODE_PATH'] = process.env['NODE_PATH']
    ? `${extractedNodeModules}${path.delimiter}${process.env['NODE_PATH']}`
    : extractedNodeModules;

  let Module: typeof import('node:module') | null = null;
  try {
    Module = createRequire(import.meta.url)('node:module');
  } catch (e) {
    log(`node:module load failed: ${(e as Error)?.message}`);
    return;
  }

  // @ts-expect-error _initPaths is internal.
  if (typeof Module._initPaths === 'function') {
    // @ts-expect-error _initPaths is internal.
    Module._initPaths();
  }

  // @ts-expect-error _resolveFilename is internal.
  const origResolve = Module._resolveFilename;
  if (typeof origResolve !== 'function') {
    log('no _resolveFilename to patch');
    return;
  }

  // @ts-expect-error _resolveFilename is internal.
  Module._resolveFilename = function patched(
    request: string,
    parent: unknown,
    isMain: boolean,
    options: unknown,
  ) {
    if (
      typeof request === 'string' &&
      (request.startsWith('@crosscopy/') ||
        request.startsWith('@img/') ||
        request.startsWith('@lydell/') ||
        request.startsWith('@silvia-odwyer/'))
    ) {
      const direct = resolveEmbeddedModule(request, extractedNodeModules);
      if (direct) {
        log(`resolved ${request} -> ${direct}`);
        return direct;
      }
      log(`could not resolve ${request} in extracted tree`);
    }

    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return origResolve.call(this, request, parent, isMain, options);
  };
}

/**
 * Returns the extraction root used when running as a Bun-compiled binary, or
 * null in dev / Node SEA modes. Consumers like ripgrep.ts look up files under
 * this dir (e.g. `vendor/ripgrep/<arch>-<os>/rg`) instead of relying on
 * sidecar paths that single-binary distributions don't ship.
 *
 * Pure — just composes the deterministic path; the directory may or may not
 * exist depending on whether extractAndHook ran successfully.
 *
 * 日本語
 * Bun コンパイル済みバイナリとして動いている場合に使う展開先のルートを返す。開発時や Node SEA モードでは null。
 * ripgrep.ts などの利用側は、単一バイナリ配布には同梱されない隣接ファイル（sidecar）のパスに頼る代わりに、
 * このディレクトリ配下（例: `vendor/ripgrep/<arch>-<os>/rg`）からファイルを探す。
 *
 * 純粋関数で、決定的なパスを組み立てるだけ。extractAndHook が成功したかどうかによって、
 * ディレクトリは存在する場合もしない場合もある。
 * 【補足】パスは tmpdir()/<CLI 名>-natives-v<バージョン>-<ユーザー名>。ユーザーごとに分けて権限の衝突を避ける。
 */
export function getBunNativesRuntimeDir(): string | null {
  if (!isInBundledMode() || Object.keys(EMBEDDED_NATIVES).length === 0) {
    return null;
  }
  const version = process.env['CLI_VERSION'] || 'dev';
  const uid =
    typeof process.getuid === 'function' ? process.getuid() : 'unknown';
  const username = userInfo().username || process.env['USER'] || String(uid);
  return path.join(
    tmpdir(),
    `${BRAND_CLI_BIN}-natives-v${getSafeName(version)}-${getSafeName(username)}`,
  );
}

/**
 * Synchronous sleep for the bootstrap retry loop. This module runs before
 * anything async is set up (it must complete before the first
 * `require('sharp')`), so we block via Atomics.wait instead of timers.
 *
 * 日本語
 * ブートストラップの再試行ループ用の同期スリープ。このモジュールは非同期処理の準備が整う前に動き
 * （最初の `require('sharp')` より前に完了していなければならない）、タイマーではなく Atomics.wait で
 * スレッドをブロックして待つ。
 * 【補足】setTimeout はイベントループに戻らないと発火しないため、import 時の同期処理の中では使えない。
 */
function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // SharedArrayBuffer unavailable — busy-wait as a crude fallback.
    // SharedArrayBuffer が使えない場合は、粗いフォールバックとしてビジーウェイトする。
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* spin */
    }
  }
}

/**
 * Fast path: if runtimeDir already holds a valid, complete tree for `key`,
 * return true. "Complete" includes every embedded file still existing on disk
 * — OS temp cleaners may delete individual .node files while keeping the
 * marker. Otherwise best-effort remove whatever is there (stale tree from an
 * old binary, a half-purged tree, or a dir that failed the security check) so
 * extractAll can rename onto a clean slot. On Windows the removal can silently
 * fail while another process holds a loaded .node DLL — the caller retries
 * with backoff.
 *
 * 日本語
 * 高速経路: runtimeDir に `key` 用の有効で完全なツリーが既にあれば true を返す。「完全」には、
 * 埋め込みファイルがすべてディスク上にまだ存在することも含む（OS の一時ファイル掃除はマーカーを残したまま
 * 個々の .node ファイルを消すことがある）。そうでなければ、そこにあるもの（古いバイナリの古いツリー、
 * 半分消されたツリー、セキュリティ検査に通らなかったディレクトリ）をベストエフォートで削除し、
 * extractAll がきれいな場所へ rename できるようにする。Windows では、別プロセスが読み込み済みの
 * .node DLL を掴んでいると削除が黙って失敗することがあり、その場合は呼び出し側がバックオフ付きで再試行する。
 */
function tryReuseOrClear(
  runtimeDir: string,
  uid: number | 'unknown',
  key: string,
): boolean {
  if (isNativesTreeIntact(runtimeDir, uid, key)) return true;
  if (!existsSync(runtimeDir)) return false;
  // Dir exists but is stale, incomplete, or untrusted — wipe so the rename
  // can land.
  // ディレクトリはあるが古い・不完全・信頼できない場合は、rename が成功するよう消去する。
  try {
    rmSync(runtimeDir, { recursive: true, force: true });
  } catch {
    // Swallowed; extractAll / the retry loop handles the consequences.
    // 例外は握りつぶす。その結果どうなるかは extractAll / 再試行ループが処理する。
  }
  return false;
}

/**
 * Ensures a usable extracted-natives tree exists and returns its path, or
 * null if extraction failed everywhere.
 *
 * Windows intermittently fails the rmSync/renameSync pair with EPERM when the
 * shared runtime dir is held open by a concurrent CLI process (loaded .node
 * DLLs) or an antivirus scan. Those locks are transient, so we retry the
 * whole reuse-or-extract cycle a few times with backoff — a racing loser also
 * lands here and picks up the winner's tree on the next pass. If the shared
 * dir stays locked, we fall back to a process-private dir whose unique name
 * needs no rename and cannot collide.
 *
 * Exported for testing.
 *
 * 日本語
 * 使用可能な展開済みネイティブのツリーを確保し、そのパスを返す。どこにも展開できなければ null。
 *
 * Windows では、共有のランタイムディレクトリが並行して動く CLI プロセス（読み込み済みの .node DLL）や
 * ウイルス対策ソフトのスキャンに開かれていると、rmSync/renameSync の組が EPERM で断続的に失敗する。
 * こうしたロックは一時的なので、「再利用または展開」のサイクル全体をバックオフ付きで数回再試行する。
 * 競合に負けたプロセスもここに来て、次の試行で勝者のツリーを拾う。共有ディレクトリがロックされたままなら、
 * 一意な名前のため rename 不要で衝突しようのないプロセス専用ディレクトリへフォールバックする。
 *
 * テストのために export している。
 *
 * 【補足】待ち時間は 1 回目 0ms、2 回目 100ms、3 回目 200ms（線形バックオフ）。
 */
export function ensureNativesExtracted(
  runtimeDir: string,
  uid: number | 'unknown',
  key: string,
): string | null {
  const maxAttempts = 3;
  const baseDelayMs = 100;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) sleepSync(baseDelayMs * (attempt - 1));
    if (tryReuseOrClear(runtimeDir, uid, key)) return runtimeDir;
    try {
      extractAll(runtimeDir, key);
      return runtimeDir;
    } catch {
      // Transient lock / lost race — loop and re-check the fast path.
      // 一時的なロック、または競合に負けた。ループして高速経路を確認し直す。
    }
  }

  // Last resort: the shared dir is stuck (e.g. an old CLI process keeps its
  // DLLs mapped for its whole lifetime). Extract into a fresh pid-scoped dir;
  // its unique name makes the final rename collision-free. Costs a duplicate
  // tree in tmpdir, which the OS tmp cleaner reclaims later.
  // 最後の手段: 共有ディレクトリが動かせない（例: 古い CLI プロセスが生存中ずっと DLL をマップしている）。
  // 新しい pid 付きディレクトリに展開する。名前が一意なので最後の rename も衝突しない。
  // tmpdir にツリーが重複する代償はあるが、後で OS の一時ファイル掃除が回収する。
  // 【補足】プロセス終了時（'exit' イベント）に削除を試みる。
  const fallbackDir = `${runtimeDir}-p${process.pid}-${Date.now()}`;
  try {
    extractAll(fallbackDir, key);
    process.once('exit', () => {
      try {
        rmSync(fallbackDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup; loaded DLLs may pin files until process death
        // ベストエフォートの後片付け。読み込み済みの DLL はプロセスが終わるまでファイルを掴んでいることがある
      }
    });
    return fallbackDir;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[${BRAND_CLI_BIN}] Warning: ${BUN_NATIVE_EXTRACTION_FAILURE_MARKER}: ${msg}\n`,
    );
    return null;
  }
}

// 【補足】起動時（モジュール読み込み時）の本処理: 展開先を決め、展開（または再利用）して require 解決をフックする。
function extractAndHook(): void {
  const runtimeDir = getBunNativesRuntimeDir();
  if (!runtimeDir) return;
  const uid =
    typeof process.getuid === 'function' ? process.getuid() : 'unknown';
  const key = computeExtractionKey();

  // If extraction fails everywhere we still want the binary to run for
  // everything that doesn't need a native module. ensureNativesExtracted has
  // already logged a warning; the next `require('sharp')` will throw on its
  // own, with a more actionable error.
  // どこにも展開できなかった場合でも、ネイティブモジュールを必要としない機能のためにバイナリは動かしたい。
  // ensureNativesExtracted が既に警告を出しており、次の `require('sharp')` がより対処しやすいエラーで
  // 自ら例外を投げる。
  const extractedDir = ensureNativesExtracted(runtimeDir, uid, key);
  if (!extractedDir) return;

  activeNativesDir = extractedDir;
  hookResolver(path.join(extractedDir, 'node_modules'));
}

/**
 * Re-validates the extracted natives tree while the process is running and
 * re-extracts it when files went missing (e.g. the OS temp cleaner purged
 * /var/folders or /tmp during a long-lived session). Returns the usable
 * runtime dir, or null when not in Bun-compiled mode or extraction failed.
 *
 * Consumers that lazily dlopen a native module long after startup (e.g. the
 * sharp image pipeline) must call this BEFORE their first require/import:
 * once a native load fails, the half-evaluated module is cached and every
 * later call fails with a cryptic minified TypeError ("T is not a function")
 * for the remainder of the process lifetime.
 *
 * 日本語
 * プロセス実行中に展開済みネイティブのツリーを再検証し、ファイルが消えていれば（例: 長時間のセッション中に
 * OS の一時ファイル掃除が /var/folders や /tmp を削除した）再展開する。使用可能なランタイムディレクトリを返し、
 * Bun コンパイルモードでない場合や展開に失敗した場合は null を返す。
 *
 * 起動からずっと後に遅延して dlopen する利用側（例: sharp の画像処理パイプライン）は、最初の require/import の
 * 「前に」これを呼ばなければならない。ネイティブの読み込みが一度失敗すると、評価途中のモジュールがキャッシュされ、
 * プロセスが終わるまで以降の呼び出しがすべて、ミニファイされた分かりにくい TypeError（"T is not a function"）で失敗する。
 *
 * 【補足】呼び出し元: utils/imageReader.ts、packages/harness/cli/src/ui/utils/macosClipboardImage.ts、
 * packages/harness/cli/src/ui/utils/nativeModifierDetector.ts。展開先が変わった場合はリゾルバーのフックも付け直す。
 */
export function repairBunNativesRuntime(): string | null {
  const runtimeDir = getBunNativesRuntimeDir();
  if (!runtimeDir) return null;
  const uid =
    typeof process.getuid === 'function' ? process.getuid() : 'unknown';
  const key = computeExtractionKey();

  const current = activeNativesDir ?? runtimeDir;
  if (isNativesTreeIntact(current, uid, key)) return current;

  const extractedDir = ensureNativesExtracted(runtimeDir, uid, key);
  if (!extractedDir) return null;

  if (extractedDir !== activeNativesDir) {
    hookResolver(path.join(extractedDir, 'node_modules'));
    activeNativesDir = extractedDir;
  }
  return extractedDir;
}

/**
 * Bun-compiled binaries leave `process.stdout.isTTY` / `process.stdin.isTTY`
 * undefined even when the process is attached to a real terminal. Node's
 * `tty.isatty(fd)` works correctly in both runtimes, so we use it to backfill
 * the properties Ink / yargs / isHeadlessMode() rely on. Without this, the
 * CLI mistakenly treats every interactive launch as headless and prints
 * help instead of entering the TUI.
 *
 * Applies to all standalone binaries (Bun-compiled and Node SEA) since both
 * may fail to propagate isTTY when the process is launched without a script path.
 *
 * 日本語
 * Bun でコンパイルしたバイナリは、実際の端末に接続されていても `process.stdout.isTTY` /
 * `process.stdin.isTTY` を undefined のままにする。Node の `tty.isatty(fd)` はどちらのランタイムでも
 * 正しく動くので、それを使って Ink / yargs / isHeadlessMode() が頼るプロパティを後から補う。
 * これが無いと、CLI は対話的な起動をすべてヘッドレスと誤認し、TUI に入らずにヘルプを表示してしまう。
 *
 * スクリプトパスなしで起動されたときに isTTY が伝わらない可能性はどちらにもあるため、
 * すべての単一バイナリ（Bun コンパイル版と Node SEA）に適用する。
 */
function polyfillIsTTY(): void {
  if (!isStandaloneBinary()) return;

  const tty = createRequire(import.meta.url)(
    'node:tty',
  ) as typeof import('node:tty');
  const probe = (fd: number): true | undefined =>
    tty.isatty(fd) ? true : undefined;
  if (process.stdin && process.stdin.isTTY === undefined) {
    // @ts-expect-error Node declares this as readonly; we're in polyfill territory.
    process.stdin.isTTY = probe(0);
  }
  if (process.stdout && process.stdout.isTTY === undefined) {
    // @ts-expect-error see above.
    process.stdout.isTTY = probe(1);
  }
  if (process.stderr && process.stderr.isTTY === undefined) {
    // @ts-expect-error see above.
    process.stderr.isTTY = probe(2);
  }
}

/**
 * Bun compile leaks the user's `NODE_OPTIONS` / `BUN_OPTIONS` env vars into
 * `process.argv` as real arguments — and duplicates the script path. Typical
 * shape on darwin when NODE_OPTIONS="--max-old-space-size=24576":
 *
 *   process.argv = [
 *     "bun",                              // argv[0]: host executable name
 *     "/$bunfs/root/index.js",            // argv[1]: compiled entry
 *     "--max-old-space-size=24576",       // leaked from NODE_OPTIONS
 *     "/$bunfs/root/index.js",            // ghost duplicate
 *     ...user args
 *   ]
 *
 * yargs with `.strict()` sees the NODE_OPTIONS flag as an unknown argument,
 * throws, the catch block calls `showHelp()` and the process exits — so the
 * CLI never enters interactive mode when run from a shell that has any
 * NODE_OPTIONS set. The SEA path (sea/sea-launch.cjs → sanitizeArgv) and the
 * release-tarball launcher both handle this; running the raw Bun binary
 * direct doesn't. Strip here so it just works.
 *
 * Strategy: find the LAST argv entry that looks like the compiled entry path
 * (/$bunfs/root/... on Unix, \\$bunfs\\... or B:/~BUN/... on Windows).
 * Everything between argv[1] and that position is runtime gunk; keep
 * argv[0] + the canonical script path + everything after it.
 *
 * 日本語
 * Bun のコンパイル版は、ユーザーの環境変数 `NODE_OPTIONS` / `BUN_OPTIONS` を本物の引数として
 * `process.argv` に漏らし、さらにスクリプトパスを重複させる。darwin で NODE_OPTIONS="--max-old-space-size=24576"
 * のときの典型的な形は上のとおり（argv[0]: ホスト実行ファイル名、argv[1]: コンパイル済みエントリ、
 * NODE_OPTIONS から漏れた引数、幽霊の重複エントリ、その後にユーザー引数）。
 *
 * `.strict()` を付けた yargs は NODE_OPTIONS のフラグを未知の引数とみなして例外を投げ、catch ブロックが
 * `showHelp()` を呼んでプロセスが終了する。つまり NODE_OPTIONS を設定したシェルから実行すると、
 * CLI は決して対話モードに入らない。SEA の経路（sea/sea-launch.cjs → sanitizeArgv）と
 * リリース用 tarball のランチャーはどちらもこれに対処しているが、生の Bun バイナリを直接実行した場合は
 * 対処されない。ここで取り除いて、そのまま動くようにする。
 *
 * 方針: コンパイル済みエントリのパスに見える argv 要素（Unix では /$bunfs/root/...、Windows では
 * \\$bunfs\\... または B:/~BUN/...）のうち「最後の」ものを探す。argv[1] からその位置までの間は
 * ランタイムが混入したゴミなので、argv[0] + 正規のスクリプトパス + それ以降の要素だけを残す。
 *
 * 【補足】process.argv は配列の参照を他所が保持している可能性があるので、新しい配列を代入せず
 * length = 0 で空にしてから push し直している（同一オブジェクトのまま中身を差し替える）【推測】。
 */
function sanitizeBunArgv(): void {
  if (!isInBundledMode() || process.argv.length < 2) return;
  const isBunfs = (p: string | undefined): boolean =>
    !!p &&
    (p.startsWith('/$bunfs/') ||
      p.startsWith('\\$bunfs\\') ||
      /^[A-Za-z]:[/\\]~BUN[/\\]/.test(p));
  let lastScriptIdx = -1;
  for (let i = 1; i < process.argv.length; i++) {
    if (isBunfs(process.argv[i])) lastScriptIdx = i;
  }
  if (lastScriptIdx <= 1) return;
  const cleaned = [
    process.argv[0],
    process.argv[lastScriptIdx],
    ...process.argv.slice(lastScriptIdx + 1),
  ];
  process.argv.length = 0;
  process.argv.push(...cleaned);
}

// 【補足】ここからがモジュール読み込み時に即実行されるトップレベル処理（副作用）。
// argv の掃除 → isTTY の補完 → （Bun バンドル実行かつ埋め込みネイティブがある場合のみ）展開とフック、の順。
sanitizeBunArgv();
polyfillIsTTY();

if (isInBundledMode() && Object.keys(EMBEDDED_NATIVES).length > 0) {
  extractAndHook();
}
