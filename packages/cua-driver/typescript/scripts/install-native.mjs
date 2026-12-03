#!/usr/bin/env node

// 【補足】このファイルの役割: npm パッケージ @qwen-code/cua-sdk の postinstall スクリプト
// （package.json の "postinstall": "node scripts/install-native.mjs"）。
// インストール時に、実行環境に合ったネイティブ成果物（Rust 共有ライブラリと Node アドオン）を
// GitHub Release からダウンロードし、SHA-256 チェックサムを検証して、ユーザーキャッシュへ展開する。
// 配置先の決定ロジックは src/native-assets.ts（ビルド後の dist/native-assets.js）を動的 import して共有する。
// Windows で CUA_DRIVER_USE_UIACCESS=1 の場合は、署名検証済みの UIAccess ワーカー exe を
// Program Files 配下へ配置する。
// テスト: test/native-assets.test.mjs（parseChecksums / ensureNativePayload / installUiAccessWorker を import）。
// 【補足】ビルド工程を経ない素の JavaScript（.mjs = ESM）なので型注釈は無い。
import { createHash } from "node:crypto"
import { createWriteStream, existsSync } from "node:fs"
import {
  copyFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { execFile } from "node:child_process"
import { x as extractTar } from "tar"

// 【補足】定数群。NATIVE_ASSETS_MODULE はビルド済みの配置ロジック、SOURCE_NATIVE_ASSETS は
// 「ソースチェックアウトかどうか」の判定用（公開パッケージには src/ が含まれない）。
// 環境変数名は native-assets.ts と同じ値を、ここでも独自に定義している。
const DEFAULT_RELEASE_ROOT =
  "https://github.com/QwenLM/qwen-code/releases/download"
const NATIVE_ASSETS_MODULE = new URL(
  "../dist/native-assets.js",
  import.meta.url,
)
const SOURCE_NATIVE_ASSETS = new URL("../src/native-assets.ts", import.meta.url)
const CUA_SDK_NATIVE_DIR_ENV = "QWEN_CUA_SDK_NATIVE_DIR"
const CUA_SDK_RELEASE_BASE_URL_ENV = "QWEN_CUA_SDK_RELEASE_BASE_URL"

// 【補足】checksums.txt（sha256sum 形式: 「<64 桁の16進> <空白> [*]<ファイル名>」）を解析し、
// ファイル名 → 小文字のハッシュ値の Map を返す。形式に合わない行は無視する。
export function parseChecksums(body) {
  const checksums = new Map()
  for (const line of body.split("\n")) {
    const match = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/iu)
    if (match) checksums.set(match[2].trim(), match[1].toLowerCase())
  }
  return checksums
}

// 【補足】ダウンロード元のベース URL 一覧を作る。QWEN_CUA_SDK_RELEASE_BASE_URL（末尾スラッシュ除去）を
// 先頭に、既定の GitHub Release（タグ cua-driver-rs-v<version>）を後ろに置き、Set で重複を除く。
function releaseBases(version, env) {
  const tag = `cua-driver-rs-v${version}`
  const override = env[CUA_SDK_RELEASE_BASE_URL_ENV]
  const bases = []
  if (override) bases.push(override.replace(/\/+$/u, ""))
  bases.push(`${DEFAULT_RELEASE_ROOT}/${tag}`)
  return [...new Set(bases)]
}

// 【補足】ベース URL を順に試し、最初に成功したレスポンスを返す（ミラー → 既定のフォールバック）。
// 各リクエストは AbortSignal.timeout(120 秒) で打ち切る。失敗したレスポンスは body を cancel して
// 接続を解放し、全滅したら各 URL の失敗理由をまとめたエラーを投げる。
// fetchImpl はテストで差し替えるための注入点（既定はグローバル fetch）。
async function fetchFirst(filename, version, env, fetchImpl) {
  const failures = []
  for (const base of releaseBases(version, env)) {
    const url = `${base}/${filename}`
    try {
      const response = await fetchImpl(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(120_000),
      })
      if (response.ok && response.body) return { response, url }
      await response.body?.cancel()
      failures.push(`${url}: HTTP ${response.status}`)
    } catch (error) {
      failures.push(
        `${url}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  throw new Error(`unable to download ${filename}: ${failures.join("; ")}`)
}

// 【補足】レスポンス本文をストリームのままファイルへ書き込み、同時に SHA-256 を計算する。
// Web Streams（fetch の body）を Readable.fromWeb で Node ストリームに変換し、pipeline で
// 「読み取り → ハッシュ計算しつつ素通しする Transform → ファイル書き込み」とつなぐ。
// 全体をメモリに載せないので大きなアーカイブでも安全。戻り値は 16 進のハッシュ文字列。
async function downloadArchive(response, destination) {
  const hash = createHash("sha256")
  const hasher = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  await pipeline(
    Readable.fromWeb(response.body),
    hasher,
    createWriteStream(destination),
  )
  return hash.digest("hex")
}

// 【補足】PowerShell の単一引用符文字列としてエスケープする（' を '' に重ねる）。
// パスをコマンド文字列に埋め込むときのインジェクション対策。
function quotePowerShell(value) {
  return `'${value.replaceAll("'", "''")}'`
}

// 【補足】Windows 向け .zip の展開。外部コマンドを順に試し、最初に成功した時点で終了する:
//   1. tar -xf（Windows 10 以降に同梱の bsdtar は zip も展開できる）
//   2. tar --force-local（GNU tar が "C:" をリモートホスト指定と誤解しないようにする）
//   3. PowerShell の Expand-Archive
// execFile はシェルを介さず引数配列で起動するので、引数のクォート問題を避けられる。
async function extractZip(archive, destination) {
  const run = promisify(execFile)
  const command =
    `Expand-Archive -LiteralPath ${quotePowerShell(archive)} ` +
    `-DestinationPath ${quotePowerShell(destination)} -Force`
  const attempts = [
    ["tar", ["-xf", archive, "-C", destination]],
    ["tar", ["--force-local", "-xf", archive, "-C", destination]],
    ["powershell", ["-NoProfile", "-NonInteractive", "-Command", command]],
  ]
  const failures = []
  for (const [executable, args] of attempts) {
    try {
      await run(executable, args, { timeout: 180_000 })
      return
    } catch (error) {
      failures.push(
        `${executable}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  throw new Error(`unable to extract ${archive}: ${failures.join("; ")}`)
}

// 【補足】展開済みディレクトリから必要ファイルを最終配置先へコピーする。手順:
//   1. 必要ファイルがすべてアーカイブに含まれているかを先に検証（足りなければ何もコピーせず失敗）。
//   2. 各ファイルを「.<名前>.<pid>.tmp」へコピーしてから rename で置き換える（同一ディレクトリ内の
//      rename はアトミックなので、他プロセスが書きかけのファイルを読むことが無い）。
//   3. 最後に complete.json（取得元・チェックサム等のメタデータ）を同様に tmp → rename で書く。
//      native-assets.ts の hasCompletedNativePayload() はこのマーカーの有無で完了を判定する。
async function installFiles(extracted, destination, target, metadata) {
  const files = [target.library, target.runtime, ...target.companions]
  for (const filename of files) {
    const source = join(extracted, filename)
    const sourceStatus = await stat(source).catch(() => undefined)
    if (!sourceStatus?.isFile()) {
      throw new Error(`${target.archive} does not contain ${filename}`)
    }
  }

  await mkdir(destination, { recursive: true })
  for (const filename of files) {
    const temporary = join(destination, `.${filename}.${process.pid}.tmp`)
    await copyFile(join(extracted, filename), temporary)
    await rename(temporary, join(destination, filename))
  }
  const marker = join(destination, `.complete.${process.pid}.tmp`)
  await writeFile(marker, `${JSON.stringify(metadata, null, 2)}\n`)
  await rename(marker, join(destination, "complete.json"))
}

// 【補足】Windows の UIAccess ワーカー（qwen-cua-driver-uia.exe）の配置先を返す。
// UIAccess 属性付きの実行ファイルは、Windows の仕様上 Program Files などの保護された場所に
// 置かれ、かつ有効な署名を持たないと UIAccess 権限で起動できないため、固定パスに配置する。
export function uiAccessWorkerPath(version, env = process.env) {
  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES
  if (!programFiles) {
    throw new Error(
      "ProgramFiles is unavailable for the required UIAccess worker",
    )
  }
  return join(
    programFiles,
    "Qwen",
    "CuaDriver",
    version,
    "qwen-cua-driver-uia.exe",
  )
}

// 【補足】PowerShell の Get-AuthenticodeSignature で exe の Authenticode 署名が "Valid" かを検証し、
// それ以外なら例外を投げる（改ざん・未署名のバイナリを特権的な場所へ配置しないためのセキュリティチェック）。
async function requireValidAuthenticodeSignature(source) {
  const run = promisify(execFile)
  const command =
    `$signature = Get-AuthenticodeSignature -LiteralPath ${quotePowerShell(source)}; ` +
    `if ($signature.Status -ne 'Valid') { ` +
    `throw \"UIAccess worker Authenticode status is $($signature.Status)\" }`
  const args = ["-NoProfile", "-NonInteractive", "-Command", command]
  try {
    await run("powershell", args, { timeout: 30_000 })
  } catch (error) {
    // Windows PowerShell 5.1 can fail to autoload the Security module, which
    // reports the error id below instead of running Get-AuthenticodeSignature.
    // Observed on the windows-2025 runner during a CUA release dry run. The id
    // is not localized, unlike the message text, and ordinary failures of the
    // signature check do not carry it, so the retry cannot mask a real result.
    //
    // 日本語
    // Windows PowerShell 5.1 は Security モジュールの自動読み込みに失敗することがあり、その場合は
    // Get-AuthenticodeSignature を実行せずに下記のエラー ID を報告する。CUA リリースの
    // ドライランで windows-2025 ランナー上で観測された。このエラー ID はメッセージ本文と違って
    // ローカライズされず、署名チェックの通常の失敗には含まれないため、このリトライが本当の
    // 検証結果を覆い隠すことはない。
    // 【補足】つまり「モジュール読み込み失敗」の場合に限り、PowerShell 7（pwsh）で再試行する。
    if (!String(error?.stderr).includes("CouldNotAutoloadMatchingModule")) {
      throw error
    }
    try {
      await run("pwsh", args, { timeout: 30_000 })
    } catch (retryError) {
      // The population that hits the 5.1 autoload failure is largely the
      // population without pwsh — chain the original diagnostic or the user
      // is sent chasing a missing pwsh instead of the autoload failure. The
      // entry renderer prints only error.message, so interpolate it.
      //
      // 日本語
      // 5.1 の自動読み込み失敗に遭遇する環境の多くは pwsh も入っていない。元の診断情報を
      // つなげておかないと、利用者は本当の原因（自動読み込み失敗）ではなく pwsh の不在を追いかける
      // ことになる。エントリーの表示処理は error.message しか出力しないので、メッセージに埋め込む。
      // 【補足】`{ cause: error }` は ES2022 の Error cause（Java の例外チェーン new Exception(msg, cause) に相当）。
      throw new Error(
        `Get-AuthenticodeSignature failed under Windows PowerShell (${error.message}) and the pwsh retry failed: ${retryError.message}`,
        { cause: error },
      )
    }
  }
}

// `verifySignature`/`mkdirImpl` are injectable (same pattern as
// ensureNativePayload's fetchImpl) so the deploy path is testable off
// Windows.
//
// 日本語
// `verifySignature`/`mkdirImpl` は（ensureNativePayload の fetchImpl と同じパターンで）注入可能に
// してあり、配置処理を Windows 以外でもテストできる。
// 【補足】処理の流れ:
//   1. 配布元（source）の署名を検証。
//   2. 配置先に既にファイルがあれば、その署名も検証して終了（再コピーしない）。
//   3. 無ければ一時名へコピー → rename で配置。失敗時は一時ファイルを掃除する。
//   4. EPERM/EACCES（権限不足）の場合は、管理者権限のターミナルで再実行するよう案内するエラーに変換する。
// copyFileImpl も同様に注入点（test/native-assets.test.mjs で権限エラーを再現するのに使う）。
export async function installUiAccessWorker(
  source,
  version,
  env,
  verifySignature = requireValidAuthenticodeSignature,
  mkdirImpl = mkdir,
  copyFileImpl = copyFile,
) {
  await verifySignature(source)
  const destination = uiAccessWorkerPath(version, env)
  const installed = await stat(destination).catch(() => undefined)
  if (installed?.isFile()) {
    await verifySignature(destination)
    return destination
  }
  const temporary = `${destination}.${process.pid}.tmp`
  try {
    await mkdirImpl(dirname(destination), { recursive: true })
    await copyFileImpl(source, temporary)
    await rename(temporary, destination)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      throw new Error(
        `Installing the UIAccess worker requires an elevated terminal: the worker must be deployed to ${destination} (${error.message}). Rerun the SDK installation from an elevated terminal with CUA_DRIVER_USE_UIACCESS=1.`,
        { cause: error },
      )
    }
    throw error
  }
  return destination
}

// 【補足】ネイティブ成果物を用意し、その配置ディレクトリを返すメイン関数。手順:
//   1. dist/native-assets.js を動的 import（await import()）して配置ロジックを取得。
//      静的 import にしないのは、ファイルが無い（未ビルドの）状態でもモジュール自体は読み込めるようにするため【推測】。
//   2. Windows + CUA_DRIVER_USE_UIACCESS=1 なら、必要ファイルに UIAccess ワーカー exe を追加。
//   3. QWEN_CUA_SDK_NATIVE_DIR 指定時はそのディレクトリを使い、ダウンロードしない。
//   4. キャッシュに完了済み成果物があればそれを使う（再ダウンロードしない）。
//   5. 無ければ古い完了マーカーを消し、一時ディレクトリで checksums.txt → アーカイブの順に取得、
//      SHA-256 を照合し、展開して installFiles() で配置する。
//   6. finally で一時ディレクトリを必ず削除する。
// 引数は分割代入（destructuring）＋デフォルト値で受け取る。Java の Builder/オプション引数の代わりに
// よく使われる書き方で、`= {}` により引数省略時も動く。
export async function ensureNativePayload({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  version,
  fetchImpl = fetch,
} = {}) {
  const {
    cachedNativeDirectory,
    cuaSdkVersion,
    hasCompletedNativePayload,
    nativeTarget,
    resolveNativeDirectory,
  } = await import(NATIVE_ASSETS_MODULE.href)
  // 【補足】`??=` は左辺が null/undefined のときだけ代入する（Null 合体代入）。
  version ??= cuaSdkVersion()
  const target = nativeTarget(platform, arch, version)
  const uiAccess = platform === "win32" && env.CUA_DRIVER_USE_UIACCESS === "1"
  if (uiAccess) target.companions = ["qwen-cua-driver-uia.exe"]
  if (env[CUA_SDK_NATIVE_DIR_ENV]) {
    const directory = resolveNativeDirectory(env, platform, arch, version)
    if (uiAccess) {
      await installUiAccessWorker(
        join(directory, "qwen-cua-driver-uia.exe"),
        version,
        env,
      )
    }
    return directory
  }

  const destination = cachedNativeDirectory(target, version, env, platform)
  if (hasCompletedNativePayload(destination, target)) {
    if (uiAccess) {
      await installUiAccessWorker(
        join(destination, "qwen-cua-driver-uia.exe"),
        version,
        env,
      )
    }
    return destination
  }
  // 【補足】これから上書きするので、先に完了マーカーを消して「不完全」状態にしておく。
  // 途中で失敗しても、中途半端な成果物が完了済みとして使われることが無い。
  await rm(join(destination, "complete.json"), {
    force: true,
    recursive: true,
  })

  const temporary = await mkdtemp(join(tmpdir(), "qwen-cua-sdk-"))
  try {
    const checksumResult = await fetchFirst(
      "checksums.txt",
      version,
      env,
      fetchImpl,
    )
    const checksums = parseChecksums(await checksumResult.response.text())
    const expected = checksums.get(target.archive)
    if (!expected) {
      throw new Error(`${target.archive} is missing from checksums.txt`)
    }

    const archiveResult = await fetchFirst(
      target.archive,
      version,
      env,
      fetchImpl,
    )
    const archive = join(temporary, basename(target.archive))
    const actual = await downloadArchive(archiveResult.response, archive)
    // 【補足】改ざんや破損したダウンロードを検出するため、チェックサムが一致しなければ配置しない。
    if (actual !== expected) {
      throw new Error(
        `checksum mismatch for ${target.archive}: expected ${expected}, got ${actual}`,
      )
    }

    const extracted = join(temporary, "extracted")
    await mkdir(extracted)
    if (target.archive.endsWith(".zip")) {
      await extractZip(archive, extracted)
    } else {
      await extractTar({ file: archive, cwd: extracted })
    }
    await installFiles(extracted, destination, target, {
      archive: target.archive,
      checksum: actual,
      source: archiveResult.url,
      version,
    })
    if (uiAccess) {
      await installUiAccessWorker(
        join(destination, "qwen-cua-driver-uia.exe"),
        version,
        env,
      )
    }
    return destination
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

// 【補足】CLI として直接実行されたとき（postinstall 経由）だけ処理する。テストから import された
// 場合は process.argv[1] がこのファイルではないので何もしない（Python の `if __name__ == "__main__"` 相当）。
// ソースチェックアウト（src/native-assets.ts が存在）ではダウンロードせず、stage:uniffi を案内する。
// 失敗時は process.exit() ではなく exitCode=1 を設定し、出力の書き出しを終えてから自然終了させる。
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : undefined
if (invokedPath === fileURLToPath(import.meta.url)) {
  if (existsSync(fileURLToPath(SOURCE_NATIVE_ASSETS))) {
    process.stdout.write(
      "@qwen-code/cua-sdk source checkout detected; use npm run stage:uniffi for local native assets\n",
    )
  } else {
    ensureNativePayload()
      .then((directory) => {
        process.stdout.write(
          `@qwen-code/cua-sdk native payload ready: ${directory}\n`,
        )
      })
      .catch((error) => {
        process.stderr.write(
          `@qwen-code/cua-sdk native installation failed: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        )
        process.exitCode = 1
      })
  }
}
