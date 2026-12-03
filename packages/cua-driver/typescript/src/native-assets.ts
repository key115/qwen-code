// 【補足】このファイルの役割: CUA SDK のネイティブ成果物（Rust の共有ライブラリ libcua_driver_sdk.* と
// Node アドオン cua_driver_node_runtime.node）が置かれたディレクトリを、プラットフォーム／アーキテクチャ／
// バージョンから決定する。
// 主な利用箇所:
//   - src/native/node-runtime.ts: resolveCuaSdkLibraryPath() / resolveCuaSdkRuntimePath() でロード先を得る。
//   - scripts/install-native.mjs: npm の postinstall で dist/native-assets.js を動的 import し、
//     nativeTarget() / cachedNativeDirectory() などでダウンロード先・展開先を決める。
// 探索順序（resolveNativeDirectory）: 環境変数 QWEN_CUA_SDK_NATIVE_DIR → パッケージ内 .native/<cacheKey>
// （ソースチェックアウトで stage:uniffi した場合）→ ユーザーキャッシュ（postinstall がダウンロードした場合）。
// 【補足】`node:fs` のような `node:` 接頭辞は Node.js 組み込みモジュールを明示する ESM の書き方。
import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// 【補足】利用者が上書きできる環境変数名:
//   - QWEN_CUA_SDK_NATIVE_DIR: ネイティブ成果物の置き場所を直接指定（ダウンロードを行わない）。
//   - QWEN_CUA_SDK_CACHE_DIR: ダウンロードキャッシュのルートを変更。
//   - QWEN_CUA_SDK_RELEASE_BASE_URL: ダウンロード元 URL を変更（install-native.mjs が同名の定数を独自定義して参照）。
export const CUA_SDK_NATIVE_DIR_ENV = "QWEN_CUA_SDK_NATIVE_DIR"
export const CUA_SDK_CACHE_DIR_ENV = "QWEN_CUA_SDK_CACHE_DIR"
export const CUA_SDK_RELEASE_BASE_URL_ENV = "QWEN_CUA_SDK_RELEASE_BASE_URL"

// 【補足】1 つのプラットフォーム向けネイティブ成果物の記述。
//   archive: GitHub Release 上のアーカイブ名、cacheKey: キャッシュ／.native 配下のサブディレクトリ名、
//   companions: 追加で必要な同梱ファイル（通常は空。Windows の UIAccess 利用時に install-native.mjs が追加）、
//   library: Rust 共有ライブラリ名、runtime: Node ネイティブアドオン（.node）名。
export interface CuaSdkNativeTarget {
  archive: string
  cacheKey: string
  companions: string[]
  library: string
  runtime: string
}

// 【補足】ESM には CommonJS の __dirname が無いため、import.meta.url（このファイルの file:// URL）から
// パスに変換して求める。ビルド後は dist/native-assets.js なので ".." がパッケージルートになる。
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

export function cuaSdkPackageRoot(): string {
  return packageRoot
}

// 【補足】パッケージの package.json から version を読み取る。この値がダウンロードするリリースタグ
// （cua-driver-rs-v<version>）とキャッシュディレクトリ名に使われるため、SDK とネイティブ成果物の版が一致する。
export function cuaSdkVersion(): string {
  const manifest = JSON.parse(
    readFileSync(join(packageRoot, "package.json"), "utf8"),
  ) as {
    version?: unknown
  }
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    throw new Error("@qwen-code/cua-sdk package version is unavailable")
  }
  return manifest.version
}

// 【補足】プラットフォームとアーキテクチャから CuaSdkNativeTarget を決める。対応は macOS（arm64/x64 とも
// ユニバーサルバイナリ）、glibc 系 Linux、Windows の arm64/x64。それ以外は例外を投げる。
// 引数はデフォルト値付きで、テスト（test/native-assets.test.mjs）から任意の組み合わせを渡せる。
export function nativeTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  version: string = cuaSdkVersion(),
): CuaSdkNativeTarget {
  const runtime = "cua_driver_node_runtime.node"
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) {
    return {
      archive: `cua-driver-rs-${version}-darwin-universal-binary.tar.gz`,
      cacheKey: "darwin-universal",
      companions: [],
      library: "libcua_driver_sdk.dylib",
      runtime,
    }
  }
  if (platform === "linux" && (arch === "arm64" || arch === "x64")) {
    // 【補足】musl 系（Alpine 等）を弾くため、Node の診断レポートに glibc の実行時バージョンがあるかを見る。
    // 判定できるのは現在のプロセスについてだけなので、platform 引数が実行中の OS と同じ場合に限ってチェックする。
    const report = process.report?.getReport() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined
    if (
      platform === process.platform &&
      report?.header?.glibcVersionRuntime === undefined
    ) {
      throw new Error("@qwen-code/cua-sdk currently requires glibc on Linux")
    }
    const releaseArch = arch === "arm64" ? "arm64" : "x86_64"
    return {
      archive: `cua-driver-rs-${version}-linux-${releaseArch}-binary.tar.gz`,
      cacheKey: `linux-${releaseArch}`,
      companions: [],
      library: "libcua_driver_sdk.so",
      runtime,
    }
  }
  if (platform === "win32" && (arch === "arm64" || arch === "x64")) {
    const releaseArch = arch === "arm64" ? "arm64" : "x86_64"
    return {
      archive: `cua-driver-rs-${version}-windows-${releaseArch}-binary.zip`,
      cacheKey: `windows-${releaseArch}`,
      companions: [],
      library: "cua_driver_sdk.dll",
      runtime,
    }
  }
  throw new Error(
    `@qwen-code/cua-sdk does not support ${platform}/${arch}; ` +
      "supported targets are macOS, glibc Linux, and Windows on arm64/x64",
  )
}

// 【補足】ダウンロードキャッシュのルート。優先順位: QWEN_CUA_SDK_CACHE_DIR →
// Windows は %LOCALAPPDATA%\Qwen\cua-sdk、その他は $XDG_CACHE_HOME（未設定なら ~/.cache）/qwen-code/cua-sdk。
// 【補足】`??` は null/undefined のときだけ右辺を使う演算子（空文字列は左辺のまま採用される）。
export function nativeCacheRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env[CUA_SDK_CACHE_DIR_ENV]
  if (override) return resolve(override)
  if (platform === "win32") {
    return join(
      env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
      "Qwen",
      "cua-sdk",
    )
  }
  return join(
    env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
    "qwen-code",
    "cua-sdk",
  )
}

// 【補足】キャッシュ内の実際の格納先: <cacheRoot>/<version>/<cacheKey>。
// バージョンごとに分けることで、SDK を更新したとき古い成果物を誤って使わない。
export function cachedNativeDirectory(
  target: CuaSdkNativeTarget = nativeTarget(),
  version: string = cuaSdkVersion(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(nativeCacheRoot(env, platform), version, target.cacheKey)
}

// 【補足】必要なファイル（library / runtime / companions）がすべて存在するかだけを確認する。
export function hasNativePayload(
  directory: string,
  target: CuaSdkNativeTarget = nativeTarget(),
): boolean {
  return (
    existsSync(join(directory, target.library)) &&
    existsSync(join(directory, target.runtime)) &&
    target.companions.every((filename) => existsSync(join(directory, filename)))
  )
}

// 【補足】ファイルが揃っていることに加え、complete.json（install-native.mjs の installFiles() が
// 最後に書き込む完了マーカー）があるかを確認する。ダウンロードや展開の途中で失敗した不完全な
// キャッシュを使わないための仕組み。
export function hasCompletedNativePayload(
  directory: string,
  target: CuaSdkNativeTarget = nativeTarget(),
): boolean {
  if (!hasNativePayload(directory, target)) return false
  try {
    return statSync(join(directory, "complete.json")).isFile()
  } catch {
    return false
  }
}

// 【補足】実行時に使うネイティブ成果物のディレクトリを決める中核関数。手順:
//   1. QWEN_CUA_SDK_NATIVE_DIR が設定されていれば、そこを使う（ファイル不足なら即エラー。他へフォールバックしない）。
//   2. パッケージ内の .native/<cacheKey>（packages/cua-driver/scripts/stage-uniffi-library.mjs が配置）。
//   3. ユーザーキャッシュ（完了マーカー complete.json 付きのもののみ）。
//   4. どれも無ければ、再インストールか環境変数の設定を促すエラーを投げる。
export function resolveNativeDirectory(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  version: string = cuaSdkVersion(),
): string {
  const target = nativeTarget(platform, arch, version)
  const explicit = env[CUA_SDK_NATIVE_DIR_ENV]
  if (explicit) {
    const directory = resolve(explicit)
    if (!hasNativePayload(directory, target)) {
      throw new Error(
        `${CUA_SDK_NATIVE_DIR_ENV}=${directory} does not contain ` +
          [target.library, target.runtime, ...target.companions].join(", "),
      )
    }
    return directory
  }

  const packaged = join(packageRoot, ".native", target.cacheKey)
  if (hasNativePayload(packaged, target)) return packaged

  const cached = cachedNativeDirectory(target, version, env, platform)
  if (hasCompletedNativePayload(cached, target)) return cached

  throw new Error(
    `@qwen-code/cua-sdk ${version} native payload is not installed for ` +
      `${platform}/${arch}. Reinstall without --ignore-scripts or set ` +
      `${CUA_SDK_NATIVE_DIR_ENV} to the directory containing ` +
      `${target.library} and ${target.runtime}.`,
  )
}

// 【補足】Rust 共有ライブラリ（.dylib/.so/.dll）の絶対パス。src/native/node-runtime.ts がモジュール読み込み時に呼ぶ。
export function resolveCuaSdkLibraryPath(): string {
  const target = nativeTarget()
  return join(resolveNativeDirectory(), target.library)
}

// 【補足】Node ネイティブアドオン（cua_driver_node_runtime.node）の絶対パス。node-runtime.ts が require() で読み込む。
export function resolveCuaSdkRuntimePath(): string {
  const target = nativeTarget()
  return join(resolveNativeDirectory(), target.runtime)
}
