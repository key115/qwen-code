/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: node_repl カーネル（./kernel.mjs）が使う ES モジュールローダー。
// セル（LLM が書いたコード）を vm.SourceTextModule として生成し、セル内の import を解決・リンクする。
// - import 指定子の種類: '@prev'（前セルの束縛）、Node 組み込み（builtin）、相対/絶対パスのローカル ESM ファイル（source）、
//   node_modules のパッケージ（native）。
// - builtin/native はホスト側で通常の import() を行い、その名前空間を vm.SyntheticModule に包んでセルの
//   コンテキストに見せる。ローカルファイルはセルと同じコンテキストの SourceTextModule として評価する。
// - 読み込み可能な範囲は readableRoots（ワークスペース等）と moduleRoots（登録済み node_modules）に制限する。
// 呼び出し元: kernel.mjs の initialize()（createModuleLoader）と handleExec()（createCell）。
// 【補足】vm.SourceTextModule / vm.SyntheticModule は Node の実験的 API で、--experimental-vm-modules が必要。
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { builtinModules, createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 【補足】ローカルモジュールのソース上限（32 MiB）と package.json の上限（1 MiB）。
// DENIED_BUILTINS: セルからの import を禁止する組み込み（process）。IMPORT_CONDITIONS: CommonJS の
// require.resolve で ESM 用エクスポート条件（"node", "import"）を優先させるための条件集合。
const MAX_MODULE_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
]);
const DENIED_BUILTINS = new Set(['process', 'node:process']);
const IMPORT_CONDITIONS = new Set(['node', 'import']);

// 【補足】モジュールローダーを生成するファクトリ。内部関数群はクロージャとして options とキャッシュを共有する
// （Java ならフィールドを持つクラスに相当）。返すのは createCell だけを持つ凍結オブジェクト。
export function createModuleLoader(options) {
  const { untrustedContext, cwd, moduleRoots, readableRoots } = options;

  const nativeModuleCaches = new WeakMap();
  const nativeNamespaceCache = new Map();
  const requireByBase = new Map();
  const cellBaseDir = fs.realpathSync(cwd);
  // Errors thrown into the cell must be constructed with the cell realm's Error
  // so `catch (e) { e instanceof Error }` holds inside the VM.
  // セルへ投げるエラーはセル側レルム（realm）の Error で生成しなければならない。そうしないと
  // VM 内で `catch (e) { e instanceof Error }` が成り立たない。
  // 【補足】vm コンテキストはホストとは別のグローバル（別レルム）を持つため、ホストの Error と
  // セルの Error は別のコンストラクタになる。
  const realmErrorConstructor = vm.runInContext('Error', untrustedContext);

  // 【補足】ホスト側のエラーを、メッセージと診断用プロパティを保ったままセル側レルムの Error に作り直す。
  function realmError(error) {
    let message = 'module loading failed';
    try {
      message = String(error?.message ?? error);
    } catch {
      // Keep the context-owned fallback.
      // コンテキスト側で用意した既定メッセージのままにする。
    }
    const wrapped = new realmErrorConstructor(message);
    // Carry over the diagnostically useful fields so a host-realm error thrown
    // by imported code (e.g. an fs ENOENT) does not collapse to message-only:
    // `catch (e) { if (e.code === 'ENOENT') ... }` is a ubiquitous Node idiom.
    // 診断に役立つフィールドを引き継ぎ、import したコードが投げたホスト側のエラー（例: fs の ENOENT）が
    // メッセージだけに潰れないようにする。`catch (e) { if (e.code === 'ENOENT') ... }` は Node で
    // 広く使われる書き方だからだ。
    try {
      if (error && typeof error === 'object') {
        if (typeof error.name === 'string') wrapped.name = error.name;
        if (error.code !== undefined) wrapped.code = error.code;
        if (error.errno !== undefined) wrapped.errno = error.errno;
        if (error.syscall !== undefined) wrapped.syscall = error.syscall;
        if (error.cause !== undefined) wrapped.cause = error.cause;
        if (typeof error.stack === 'string') wrapped.stack = error.stack;
      }
    } catch {
      // A hostile getter must not defeat error wrapping.
      // 悪意ある getter によってエラーのラップ処理が失敗してはならない。
    }
    return wrapped;
  }

  // 【補足】セル内の動的 import()（importModuleDynamically）の入口。失敗時のエラーをセル側レルムに揃える。
  async function importDynamicSafely(specifier, record) {
    try {
      return await importDynamic(specifier, record);
    } catch (error) {
      // A throw from the imported module's own code is already a cell-realm
      // value: rethrow it untouched so its class, `code`, custom properties and
      // stack survive. Only loader-originated (host-realm) failures get
      // rewrapped, so that `catch (e) { e instanceof Error }` holds in the cell.
      // import したモジュール自身のコードが投げた例外は既にセル側レルムの値なので、
      // クラス・`code`・独自プロパティ・スタックが残るよう、そのまま再スローする。
      // ローダー由来（ホスト側レルム）の失敗だけを包み直し、セル内で
      // `catch (e) { e instanceof Error }` が成り立つようにする。
      if (error instanceof realmErrorConstructor) throw error;
      throw realmError(error);
    }
  }

  function isUnder(child, parent) {
    const relative = path.relative(parent, child);
    return (
      relative === '' ||
      (!relative.startsWith('..') && !path.isAbsolute(relative))
    );
  }

  // 【補足】ディレクトリの実パスを返す。存在しない・ディレクトリでない場合は例外。
  function canonicalDirectory(directory) {
    const real = fs.realpathSync(directory);
    if (!fs.statSync(real).isDirectory()) {
      throw new Error(`not a directory: ${directory}`);
    }
    return real;
  }

  function sameCanonicalPath(left, right) {
    const normalizedLeft = path.resolve(left);
    const normalizedRight = path.resolve(right);
    return process.platform === 'win32'
      ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
      : normalizedLeft === normalizedRight;
  }

  function toNodeBuiltinSpecifier(specifier) {
    return specifier.startsWith('node:') ? specifier : `node:${specifier}`;
  }

  // 【補足】'process' / 'node:process' のような禁止組み込みかを、node: 接頭辞の有無に関わらず判定する。
  function isDeniedBuiltin(specifier) {
    const normalized = specifier.startsWith('node:')
      ? specifier.slice(5)
      : specifier;
    return DENIED_BUILTINS.has(specifier) || DENIED_BUILTINS.has(normalized);
  }

  // 【補足】bare パッケージ名を探索する node_modules の一覧を、毎回ファイルシステムから計算し直す。
  // 1. 登録済みの moduleRoots: 現在の実パスが登録時の canonicalPath と一致するものだけ採用する
  //    （登録後にシンボリックリンクが別の場所へ差し替えられたら無効化する＝ re-link 対策）。
  // 2. 暗黙のルート（cwd/node_modules）: 登録済みでなければ、ゼロ設定で使えるよう追加する。
  function moduleSearchRoots() {
    const roots = [];
    for (const candidate of moduleRoots) {
      try {
        const real = canonicalDirectory(candidate.path);
        if (
          sameCanonicalPath(candidate.canonicalPath, real) &&
          !roots.some((root) => sameCanonicalPath(root.canonicalPath, real))
        ) {
          roots.push({ path: candidate.path, canonicalPath: real });
        }
      } catch {
        // Missing search roots do not participate in resolution.
        // 存在しない探索ルートは解決に参加しない。
      }
    }
    const cwdRoot = path.join(cellBaseDir, 'node_modules');
    // Only apply the implicit zero-config root when the cwd node_modules is not
    // itself a registered root: a registered entry carries a canonical baseline
    // and its own re-link/revocation guard above, which the implicit branch
    // must not undermine by independently following a swapped symlink.
    //
    // 日本語
    // cwd の node_modules 自体が登録済みのルートでない場合にのみ、暗黙のゼロ設定ルートを適用する。
    // 登録済みのエントリは正規化済みの基準値と、上記の再リンク／取り消しのガードを持っている。
    // 暗黙の分岐が差し替えられたシンボリックリンクを独自にたどって、そのガードを無効化してはならない。
    const cwdRootIsRegistered = moduleRoots.some((candidate) => {
      try {
        // Canonicalize the stable parent, not node_modules itself: the root
        // may have been replaced, and following it here would erase the
        // registration-time identity that the branch above just rejected.
        // node_modules そのものではなく、安定している親ディレクトリを正規化する。ルートが差し替えられて
        // いる可能性があり、ここでそれをたどると、上の分岐がまさに拒否した「登録時の同一性」を
        // 消してしまうからだ。
        const anchoredPath = path.join(
          canonicalDirectory(path.dirname(candidate.path)),
          path.basename(candidate.path),
        );
        return sameCanonicalPath(anchoredPath, cwdRoot);
      } catch {
        return false;
      }
    });
    if (!cwdRootIsRegistered) {
      try {
        // The implicit root has no registration-time baseline, so there is no
        // re-link to guard against — resolve it and use the real target
        // directly. Requiring cwdRoot === realpath(cwdRoot) wrongly dropped a
        // symlinked node_modules, which is the norm under pnpm / monorepo
        // hoisting / shared CI caches, breaking zero-config resolution.
        // 暗黙のルートには登録時の基準値がないので、守るべき再リンクも存在しない。解決して実際の
        // 対象ディレクトリをそのまま使う。以前は cwdRoot === realpath(cwdRoot) を要求していたため、
        // pnpm・モノレポの巻き上げ（hoisting）・共有 CI キャッシュでは普通であるシンボリックリンクの
        // node_modules を誤って除外し、ゼロ設定の解決を壊していた。
        const real = canonicalDirectory(cwdRoot);
        if (
          !roots.some((root) => sameCanonicalPath(root.canonicalPath, real))
        ) {
          roots.push({ path: cwdRoot, canonicalPath: real });
        }
      } catch {
        // The working directory does not need to contain node_modules.
        // 作業ディレクトリに node_modules が無くても構わない。
      }
    }
    return roots;
  }

  // 【補足】ベースディレクトリごとに createRequire() の結果をキャッシュする（CommonJS 方式の解決用）。
  function getRequireForBase(base) {
    let require = requireByBase.get(base);
    if (!require) {
      require = createRequire(path.join(base, '__qwen_node_repl__.cjs'));
      requireByBase.set(base, require);
    }
    return require;
  }

  // 【補足】bare パッケージ名（例: 'lodash'）を解決する。各探索ルートの親ディレクトリを基準に、
  // まず ESM の import.meta.resolve、失敗したら CommonJS の require.resolve を試す。
  // 解決結果の実パスが探索ルート配下でなければ（シンボリックリンクでの脱出など）採用しない。
  // 「見つからない」エラーは次のルートへ進み、それ以外の最初のエラーは最後に投げる。
  function resolveNativePackage(specifier) {
    const roots = moduleSearchRoots();
    const bases = roots.map((root) => path.dirname(root.path));

    let firstError = null;
    for (const base of [...new Set(bases)]) {
      try {
        const parentUrl = pathToFileURL(
          path.join(base, '__qwen_node_repl__.mjs'),
        ).href;
        let resolved;
        try {
          resolved = fileURLToPath(import.meta.resolve(specifier, parentUrl));
        } catch (importError) {
          try {
            resolved = getRequireForBase(base).resolve(specifier, {
              conditions: IMPORT_CONDITIONS,
            });
          } catch {
            throw importError;
          }
        }
        const canonical = fs.realpathSync(resolved);
        if (!roots.some((root) => isUnder(canonical, root.canonicalPath))) {
          continue;
        }
        return {
          kind: 'native',
          filePath: canonical,
          specifier,
        };
      } catch (error) {
        if (
          error?.code === 'MODULE_NOT_FOUND' ||
          error?.code === 'ERR_MODULE_NOT_FOUND'
        ) {
          continue;
        }
        firstError ??= error;
      }
    }
    if (firstError) throw firstError;
    throw new Error(
      `cannot resolve package '${specifier}' from ${roots.length} module roots`,
    );
  }

  // 【補足】package.json を読んでよいルートの一覧（readableRoots と登録済み moduleRoots）。
  // 実パスが登録時と一致しないもの（差し替えられたもの）や削除されたものは除外する。
  function allowedRoots() {
    const roots = [];
    for (const candidate of [
      ...readableRoots,
      ...moduleRoots.map((root) => root.canonicalPath),
    ]) {
      try {
        const real = canonicalDirectory(candidate);
        if (sameCanonicalPath(candidate, real)) roots.push(real);
      } catch {
        // A removed root simply stops resolving new imports.
        // 削除されたルートは、単に新しい import の解決に使われなくなるだけである。
      }
    }
    return roots;
  }

  // 【補足】相対/絶対パスで指定されたローカルファイルを検証する（実在するファイル・サイズ上限・ESM であること）。
  function resolveLocalSource(candidate, localDefaultEsm) {
    let filePath;
    try {
      filePath = fs.realpathSync(candidate);
    } catch {
      throw new Error(`module file not found: ${candidate}`);
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error(`module is not a file: ${candidate}`);
    if (stat.size > MAX_MODULE_SOURCE_BYTES) {
      throw new Error(
        `module exceeds the ${MAX_MODULE_SOURCE_BYTES}-byte source limit: ${candidate}`,
      );
    }
    assertEsm(filePath, localDefaultEsm);
    return filePath;
  }

  // 【補足】許可ルート配下の package.json だけを、サイズ上限付きで読み込む。
  function readJson(filePath) {
    let real;
    try {
      real = fs.realpathSync(filePath);
    } catch {
      throw new Error(`invalid package.json: ${filePath}`);
    }
    if (!allowedRoots().some((root) => isUnder(real, root))) {
      throw new Error(`package.json is outside the allowed roots: ${filePath}`);
    }
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > MAX_PACKAGE_JSON_BYTES) {
      throw new Error(`invalid package.json: ${filePath}`);
    }
    return JSON.parse(fs.readFileSync(real, 'utf8'));
  }

  // 【補足】ファイルから親方向へ最大 40 階層たどり、最も近い package.json の "type" を返す
  // （"module" なら ESM、それ以外は CommonJS）。Node 自体の .js 判定規則と同じ考え方。
  function nearestPackageType(filePath) {
    let directory = path.dirname(filePath);
    for (let depth = 0; depth < 40; depth++) {
      const packageJson = path.join(directory, 'package.json');
      try {
        return readJson(packageJson).type === 'module' ? 'module' : 'commonjs';
      } catch {
        // Keep walking.
        // 読めなければさらに親へ進む。
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    return 'commonjs';
  }

  // 【補足】ローカル import は ESM に限定する。.mjs は常に可、.js はセルからの直接 import
  // （localDefaultEsm=true）か type=module のパッケージ内なら可。CommonJS や他の拡張子はエラー。
  function assertEsm(filePath, localDefaultEsm) {
    if (filePath.endsWith('.mjs')) return;
    if (filePath.endsWith('.js')) {
      if (localDefaultEsm || nearestPackageType(filePath) === 'module') {
        return;
      }
      throw new Error(
        `local CommonJS file imports are not supported; ${filePath} is not in a type=module package`,
      );
    }
    throw new Error(
      `node_repl local file imports only support .js and .mjs ESM: ${filePath}`,
    );
  }

  // 【補足】import 指定子を { kind, ... } に解決する中心関数。
  // - '@prev': セル自身以外からは参照不可（linker() で先に処理される）
  // - 組み込み: 禁止リストを確認し、'node:xxx' 形式に正規化（kind 'builtin'）
  // - file: URL / './' / '../' / 絶対パス: 参照元の baseDir 基準でローカル ESM として解決（kind 'source'）
  // - それ以外: node_modules のパッケージとして解決（kind 'native'）
  function resolveSpecifier(specifier, referencingRecord) {
    if (specifier === '@prev') {
      throw new Error('@prev is available only to the generated REPL cell');
    }
    if (BUILTINS.has(specifier)) {
      if (isDeniedBuiltin(specifier)) {
        throw new Error(
          `Importing module "${specifier}" is not allowed in node_repl`,
        );
      }
      return {
        kind: 'builtin',
        specifier: toNodeBuiltinSpecifier(specifier),
      };
    }
    if (specifier.startsWith('file:')) specifier = fileURLToPath(specifier);
    if (
      specifier.startsWith('./') ||
      specifier.startsWith('../') ||
      path.isAbsolute(specifier)
    ) {
      const candidate = path.resolve(referencingRecord.baseDir, specifier);
      const filePath = resolveLocalSource(
        candidate,
        referencingRecord.localDefaultEsm,
      );
      return {
        kind: 'source',
        filePath,
        localDefaultEsm: referencingRecord.localDefaultEsm,
      };
    }
    return resolveNativePackage(specifier);
  }

  // 【補足】import.meta.resolve() が返す文字列（組み込み/パッケージは指定子、ローカルは file: URL）。
  function importTarget(resolved) {
    if (resolved.kind === 'builtin' || resolved.kind === 'native') {
      return resolved.specifier;
    }
    return pathToFileURL(resolved.filePath).href;
  }

  // 【補足】モジュール内の import.meta（url / filename / dirname / main / resolve）を設定する。
  function initializeImportMeta(meta, record, isMain) {
    const filename = record.filePath;
    meta.url = pathToFileURL(filename).href;
    meta.filename = filename;
    meta.dirname = path.dirname(filename);
    meta.main = isMain;
    meta.resolve = (specifier) =>
      importTarget(resolveSpecifier(specifier, record));
  }

  // 【補足】ローカルファイルを SourceTextModule として生成し、レコード（モジュールとメタ情報）を返す。
  // scope はセルごとのキャッシュで、同じセル内で同じファイルを二重に生成しないようにする
  // （セルが変わると新しい scope になるので、ファイルの変更は次のセルで反映される）。
  function constructRecord(resolved, scope) {
    if (resolved.kind !== 'source') {
      throw new Error(`cannot construct source module for ${resolved.kind}`);
    }
    const cached = scope.get(resolved.filePath);
    if (cached) return cached;

    const context = untrustedContext;
    const source = fs.readFileSync(resolved.filePath, 'utf8');
    const identifier = pathToFileURL(resolved.filePath).href;
    const record = {
      module: null,
      context,
      filePath: resolved.filePath,
      baseDir: path.dirname(resolved.filePath),
      localDefaultEsm: resolved.localDefaultEsm,
      scope,
      evaluatePromise: null,
    };
    record.module = new vm.SourceTextModule(source, {
      context,
      identifier,
      initializeImportMeta(meta) {
        initializeImportMeta(meta, record, false);
      },
      importModuleDynamically: (specifier) =>
        importDynamicSafely(specifier, record),
    });
    scope.set(resolved.filePath, record);
    return record;
  }

  // 【補足】ホスト側で import した名前空間オブジェクトを、同じエクスポート名を持つ SyntheticModule に包む。
  // vm コンテキスト内のモジュールグラフにホストのモジュールを直接リンクできないための橋渡し。
  function syntheticFromNamespace(namespace, context, identifier) {
    const keys = Object.getOwnPropertyNames(namespace);
    return new vm.SyntheticModule(
      keys,
      function initialize() {
        for (const key of keys) this.setExport(key, namespace[key]);
      },
      { context, identifier },
    );
  }

  // 【補足】コンテキストごとの SyntheticModule キャッシュ（WeakMap なのでコンテキスト破棄時に解放される）。
  function nativeCacheFor(context) {
    let cache = nativeModuleCaches.get(context);
    if (!cache) {
      cache = new Map();
      nativeModuleCaches.set(context, cache);
    }
    return cache;
  }

  // 【補足】組み込み/パッケージをホスト側の import() で読み込み、名前空間 Promise をキャッシュする。
  async function loadNativeNamespace(resolved) {
    const key =
      resolved.kind === 'builtin'
        ? `builtin:${resolved.specifier}`
        : `package:${resolved.filePath}`;
    let promise = nativeNamespaceCache.get(key);
    if (!promise) {
      promise =
        resolved.kind === 'builtin'
          ? import(resolved.specifier)
          : import(pathToFileURL(resolved.filePath).href);
      nativeNamespaceCache.set(key, promise);
      // Cache successes (Node singleton semantics) but evict failures, so a
      // transient error (mid-install, EMFILE, a since-fixed syntax error) does
      // not poison the specifier for the kernel's whole lifetime.
      // 成功はキャッシュする（Node のシングルトンの意味論）が、失敗はキャッシュから外す。
      // そうしないと一時的なエラー（インストール途中、EMFILE、後で直った構文エラー）によって、
      // その指定子がカーネルの生存期間中ずっと使えなくなってしまう。
      promise.catch(() => {
        if (nativeNamespaceCache.get(key) === promise) {
          nativeNamespaceCache.delete(key);
        }
      });
    }
    return promise;
  }

  // 【補足】静的 import 用。名前空間を SyntheticModule に包んだものを、成功時のみキャッシュする。
  async function loadSyntheticModule(resolved, context) {
    const key =
      resolved.kind === 'builtin'
        ? `builtin:${resolved.specifier}`
        : `package:${resolved.filePath}`;
    const cache = nativeCacheFor(context);
    let promise = cache.get(key);
    if (!promise) {
      promise = (async () => {
        const namespace = await loadNativeNamespace(resolved);
        return syntheticFromNamespace(
          namespace,
          context,
          `qwen-node-repl:${key}`,
        );
      })();
      cache.set(key, promise);
      promise.catch(() => {
        if (cache.get(key) === promise) cache.delete(key);
      });
    }
    return promise;
  }

  // 【補足】SourceTextModule.link() に渡すリンカー。静的 import ごとに呼ばれ、リンク先のモジュールを返す。
  // '@prev' は createPreviousModule() で作った前セルの束縛モジュールに結び付ける。
  async function linker(specifier, referencingRecord, previousModule) {
    if (specifier === '@prev' && previousModule) return previousModule;
    const resolved = resolveSpecifier(specifier, referencingRecord);
    if (resolved.kind === 'builtin' || resolved.kind === 'native') {
      return loadSyntheticModule(resolved, referencingRecord.context);
    }
    // Every record lives in the single cell context, so no cross-realm bridge
    // is needed here.
    // すべてのレコードは単一のセル用コンテキスト内にあるので、ここでレルム間の橋渡しは不要である。
    return constructRecord(resolved, referencingRecord.scope).module;
  }

  // 【補足】ローカルモジュールをリンク・評価する（動的 import 用）。evaluatePromise に保存して、
  // 同じモジュールへの並行した import が評価を重複させないようにする。
  async function evaluateRecord(record) {
    if (!record.evaluatePromise) {
      record.evaluatePromise = (async () => {
        if (record.module.status === 'unlinked') {
          await record.module.link((specifier) =>
            linker(specifier, record, null),
          );
        }
        if (record.module.status === 'linked') {
          await record.module.evaluate();
        } else if (record.module.status === 'errored') {
          throw record.module.error;
        }
      })();
    }
    await record.evaluatePromise;
    if (record.module.status === 'errored') throw record.module.error;
    return record;
  }

  // 【補足】動的 import() の本体。組み込み/パッケージは名前空間を、ローカルは評価済みモジュールを返す。
  async function importDynamic(specifier, referencingRecord) {
    const resolved = resolveSpecifier(specifier, referencingRecord);
    if (resolved.kind === 'builtin' || resolved.kind === 'native') {
      return loadNativeNamespace(resolved);
    }
    const record = constructRecord(resolved, referencingRecord.scope);
    await evaluateRecord(record);
    // Single cell context: the record's module is directly usable.
    // セル用コンテキストは 1 つだけなので、レコードのモジュールをそのまま使える。
    return record.module;
  }

  // 【補足】前セルまでの束縛を '@prev' という SyntheticModule として公開する。各エクスポートは値そのものではなく
  // 参照オブジェクト（{ value }）なので、新しいセルが let 変数を再代入すると共有された値が更新される。
  // cell-transform.ts が生成したセルのコードは `import { ... } from '@prev'` でこれを受け取る。
  function createPreviousModule(previousBindings) {
    const names = [...previousBindings.keys()].sort();
    return new vm.SyntheticModule(
      names,
      function initialize() {
        for (const name of names) {
          this.setExport(name, previousBindings.get(name).reference);
        }
      },
      { context: untrustedContext, identifier: '@prev' },
    );
  }

  // 【補足】1 つのセルを SourceTextModule として生成する。戻り値の evaluate() でリンクと評価を行う
  // （kernel.mjs の handleExec() から timeout 付きで呼ばれる）。セルごとに新しい cellCache を持つ。
  function createCell(source, identifier, previousBindings) {
    const cellCache = new Map();
    const previousModule = createPreviousModule(previousBindings);
    const record = {
      module: null,
      context: untrustedContext,
      filePath: identifier,
      baseDir: cellBaseDir,
      localDefaultEsm: true,
      scope: cellCache,
      evaluatePromise: null,
    };
    record.module = new vm.SourceTextModule(source, {
      context: untrustedContext,
      identifier,
      // The generated prelude occupies exactly one physical line before the
      // user's source, so shift reported line numbers back by one to match the
      // code the caller actually wrote. Keep in sync with cell-transform.ts,
      // which joins the prelude without newlines for this reason.
      // 生成されたプレリュード（前置コード）はユーザーのソースの前にちょうど 1 物理行を占めるので、
      // 報告される行番号を 1 つ戻して、呼び出し側が実際に書いたコードと一致させる。
      // cell-transform.ts と同期を保つこと（同ファイルはこの理由でプレリュードを改行なしで連結している）。
      lineOffset: -1,
      initializeImportMeta(meta) {
        initializeImportMeta(meta, record, true);
      },
      importModuleDynamically: (specifier) =>
        importDynamicSafely(specifier, record),
    });
    return {
      module: record.module,
      async evaluate(options) {
        await record.module.link((specifier) =>
          linker(specifier, record, previousModule),
        );
        await record.module.evaluate(options);
      },
    };
  }

  return Object.freeze({ createCell });
}
