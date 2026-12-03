import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { c as createTar } from "tar"

// 【補足】このファイルの役割: CUA SDK のネイティブ成果物（Rust 共有ライブラリと Node アドオン）の
// 「どこに置くか（src/native-assets.ts）」と「どう取得・検証・配置するか（scripts/install-native.mjs、
// npm の postinstall で実行）」を検証するユニットテスト。
// ネットワークには一切出ない: fetchImpl（fetch の差し替え口）にフェイク関数を渡し、
// tar パッケージでその場で作ったアーカイブとチェックサムを返させる。
// Windows の UIAccess ワーカー配置は、署名検証・mkdir・copy を引数で差し替えて権限エラー等を再現する。
// 【補足】dist/native-assets.js（ビルド後の JS）を import するので、先に `npm run build` が必要。

import {
  hasNativePayload,
  nativeTarget,
  resolveNativeDirectory,
} from "../dist/native-assets.js"
import {
  ensureNativePayload,
  installUiAccessWorker,
  parseChecksums,
  uiAccessWorkerPath,
} from "../scripts/install-native.mjs"

// 【補足】OS/アーキテクチャ → GitHub Release 上のアーカイブ名の対応表を確認する。
// macOS は arm64 でもユニバーサルバイナリ、Windows は .zip、未対応 OS（freebsd）は例外になること。
// 名前がずれるとダウンロードが 404 になりインストールできなくなるため、命名規則を固定しておく。
test("release target mapping uses Qwen binary archives", () => {
  assert.equal(
    nativeTarget("darwin", "arm64", "1.2.3").archive,
    "cua-driver-rs-1.2.3-darwin-universal-binary.tar.gz",
  )
  assert.equal(
    nativeTarget("linux", "x64", "1.2.3").archive,
    "cua-driver-rs-1.2.3-linux-x86_64-binary.tar.gz",
  )
  assert.equal(
    nativeTarget("win32", "arm64", "1.2.3").archive,
    "cua-driver-rs-1.2.3-windows-arm64-binary.zip",
  )
  assert.deepEqual(nativeTarget("win32", "x64", "1.2.3").companions, [])
  assert.throws(() => nativeTarget("freebsd", "x64", "1.2.3"))
})

// 【補足】QWEN_CUA_SDK_NATIVE_DIR で指定したディレクトリは「絶対」であることを確認する:
//   1. 中身が空なら、他の候補（.native/ やキャッシュ）へフォールバックせず例外を投げる。
//   2. 必要なファイル（library / runtime / companions）を置くと、そのディレクトリがそのまま返る。
// 黙って別の場所のライブラリを読み込むと、利用者が意図しない版が使われて原因追跡が難しくなるため。
test("an explicit native directory is authoritative", () => {
  const directory = mkdtempSync(join(tmpdir(), "cua-sdk-native-explicit-"))
  const target = nativeTarget(process.platform, process.arch, "1.2.3")
  try {
    assert.throws(() =>
      resolveNativeDirectory(
        { QWEN_CUA_SDK_NATIVE_DIR: directory },
        process.platform,
        process.arch,
        "1.2.3",
      ),
    )
    writeFileSync(join(directory, target.library), "library")
    writeFileSync(join(directory, target.runtime), "runtime")
    for (const companion of target.companions ?? []) {
      writeFileSync(join(directory, companion), "companion")
    }
    assert.equal(
      resolveNativeDirectory(
        { QWEN_CUA_SDK_NATIVE_DIR: directory },
        process.platform,
        process.arch,
        "1.2.3",
      ),
      directory,
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// 【補足】インストーラーの正常系を通しで確認する。手順:
//   1. キャッシュ先に「完了マーカー（complete.json）の無い」古いファイルを置いておく（中断されたインストールの再現）。
//   2. source に正しい中身を置いて tar.gz を作り、その SHA-256 を計算する。
//   3. フェイク fetch は checksums.txt には「<ハッシュ>  <アーカイブ名>」を、それ以外にはアーカイブ本体を返す。
//   4. ensureNativePayload() 後、ファイルが正しい中身で上書きされ、complete.json に version が記録され、
//      checksums.txt → アーカイブの順に 2 回だけ取得したことを確認する。
//   5. 2 回目の呼び出し（リリース URL 指定なし）はキャッシュを再利用し、fetch を一度も呼ばないことを確認する。
test("native installer verifies and extracts the matching release archive", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cua-sdk-native-install-"))
  const source = join(directory, "source")
  const cache = join(directory, "cache")
  mkdirSync(source)
  const version = "9.8.7"
  const target = nativeTarget("linux", "x64", version)
  const destination = join(cache, version, target.cacheKey)
  mkdirSync(destination, { recursive: true })
  writeFileSync(join(destination, target.library), "uncommitted-library")
  writeFileSync(join(destination, target.runtime), "uncommitted-runtime")
  const env = {
    QWEN_CUA_SDK_CACHE_DIR: cache,
    QWEN_CUA_SDK_RELEASE_BASE_URL: "https://release.invalid/tag",
  }
  writeFileSync(join(source, target.library), "sdk-library")
  writeFileSync(join(source, target.runtime), "node-runtime")
  const archive = join(directory, target.archive)
  await createTar({ cwd: source, file: archive, gzip: true }, [
    target.library,
    target.runtime,
  ])
  const archiveBytes = readFileSync(archive)
  const checksum = createHash("sha256").update(archiveBytes).digest("hex")
  // 【補足】fetch のフェイク。呼ばれた URL を記録し、Web 標準の Response オブジェクトを返す
  // （Node 18 以降は Response がグローバルに存在する）。`.invalid` は実在しないことが保証されたドメイン。
  const requests = []
  const fetchImpl = async (url) => {
    requests.push(String(url))
    return String(url).endsWith("checksums.txt")
      ? new Response(`${checksum}  ${target.archive}\n`)
      : new Response(archiveBytes)
  }

  try {
    // 【補足】ファイルはあっても complete.json が無いので、まだ「未インストール」と判定されるはず。
    assert.throws(
      () => resolveNativeDirectory(env, "linux", "x64", version),
      /native payload is not installed/u,
    )
    const installed = await ensureNativePayload({
      arch: "x64",
      env,
      fetchImpl,
      platform: "linux",
      version,
    })
    assert.equal(installed, destination)
    assert.equal(hasNativePayload(installed, target), true)
    assert.equal(
      readFileSync(join(installed, target.library), "utf8"),
      "sdk-library",
    )
    assert.equal(
      readFileSync(join(installed, target.runtime), "utf8"),
      "node-runtime",
    )
    assert.equal(
      JSON.parse(readFileSync(join(installed, "complete.json"), "utf8"))
        .version,
      version,
    )
    assert.deepEqual(requests, [
      "https://release.invalid/tag/checksums.txt",
      `https://release.invalid/tag/${target.archive}`,
    ])

    // 【補足】記録をクリアして 2 回目を実行。キャッシュ済みなのでネットワークアクセスが 0 件のはず。
    requests.length = 0
    assert.equal(
      await ensureNativePayload({
        arch: "x64",
        env: { QWEN_CUA_SDK_CACHE_DIR: cache },
        fetchImpl,
        platform: "linux",
        version,
      }),
      installed,
    )
    assert.deepEqual(requests, [])
    assert.equal(
      resolveNativeDirectory(env, "linux", "x64", version),
      destination,
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// 【補足】改ざん・破損対策の確認: checksums.txt のハッシュ（全部 0）とダウンロード内容が一致しない場合、
// 「checksum mismatch」で失敗し、キャッシュ先に使用可能な成果物が残らない（hasNativePayload が false）こと。
// 検証に失敗したバイナリが次回以降に読み込まれると、任意コード実行につながり得るため重要。
test("checksum mismatch never exposes a native payload", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cua-sdk-native-mismatch-"))
  const version = "9.8.6"
  const target = nativeTarget("linux", "x64", version)
  const env = {
    QWEN_CUA_SDK_CACHE_DIR: join(directory, "cache"),
    QWEN_CUA_SDK_RELEASE_BASE_URL: "https://release.invalid/tag",
  }
  const fetchImpl = async (url) =>
    String(url).endsWith("checksums.txt")
      ? new Response(`${"0".repeat(64)}  ${target.archive}\n`)
      : new Response("corrupt")
  try {
    await assert.rejects(
      ensureNativePayload({
        arch: "x64",
        env,
        fetchImpl,
        platform: "linux",
        version,
      }),
      /checksum mismatch/u,
    )
    assert.equal(
      hasNativePayload(
        join(env.QWEN_CUA_SDK_CACHE_DIR, version, target.cacheKey),
        target,
      ),
      false,
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// 【補足】parseChecksums() は `sha256sum` コマンドの出力形式（64 桁の 16 進ハッシュ + 空白 2 つ + ファイル名）
// の行だけを Map<ファイル名, ハッシュ> にし、形式外の行（"invalid"）は無視することを確認する。
test("checksum parser accepts sha256sum output only", () => {
  assert.deepEqual(
    [...parseChecksums(`${"a".repeat(64)}  archive.tar.gz\ninvalid\n`)],
    [["archive.tar.gz", "a".repeat(64)]],
  )
})

// 【補足】Windows の UIAccess ワーカー（他アプリの UI を操作するために特別な権限で動く exe）は、
// 管理者しか書き込めない Program Files 配下のバージョン別パスに置く必要がある（Windows の UIAccess 要件）。
// そのパスの組み立てと、ProgramFiles 環境変数が無い場合にエラーになることを確認する。
// String.raw`...` はバックスラッシュをエスケープとして解釈しないテンプレートリテラル（Windows パス用）。
test("UIAccess worker uses the versioned secure Windows path", () => {
  assert.equal(
    uiAccessWorkerPath("1.2.3", { ProgramFiles: String.raw`C:\Program Files` }),
    join(
      String.raw`C:\Program Files`,
      "Qwen",
      "CuaDriver",
      "1.2.3",
      "qwen-cua-driver-uia.exe",
    ),
  )
  assert.throws(() => uiAccessWorkerPath("1.2.3", {}), /ProgramFiles/u)
})

// 【補足】通常の Windows インストール（CUA_DRIVER_USE_UIACCESS 未指定）では UIAccess ワーカーも
// Program Files も不要で、QWEN_CUA_SDK_NATIVE_DIR 指定時はダウンロードもしない（fetchImpl が呼ばれたら例外）ことを確認する。
test("default Windows native installation needs no UIAccess worker or Program Files", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cua-sdk-windows-ordinary-"));
  try {
    const target = nativeTarget("win32", "x64", "1.2.3");
    writeFileSync(join(directory, target.library), "library fixture");
    writeFileSync(join(directory, target.runtime), "runtime fixture");
    const result = await ensureNativePayload({
      env: { QWEN_CUA_SDK_NATIVE_DIR: directory }, platform: "win32", arch: "x64", version: "1.2.3",
      fetchImpl: () => { throw new Error("explicit native payload must not download"); },
    });
    assert.equal(result, directory);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

// 【補足】UIAccess ワーカー配置時のエラーメッセージを確認する。installUiAccessWorker の引数は
// (配布元パス, バージョン, env, 署名検証関数, mkdir 関数, copyFile 関数) で、後ろ 3 つをフェイクに差し替える。
//   - mkdir / copy の各段階で EPERM（権限不足）を起こすと、配置先パスと
//     「管理者権限のターミナルで CUA_DRIVER_USE_UIACCESS=1 を付けて再実行せよ」という案内を含むエラーになり、
//     元のエラーが cause に保持されること（install.ps1 という古い案内が出ないこと）。
//   - 署名検証は配布元に対して 1 回だけ呼ばれていること（calls）。
//   - ENOSPC（ディスク容量不足）のような権限以外のエラーは、包まずそのまま再送出されること。
test("installUiAccessWorker explains mkdir and copy permission failures", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cua-deploy-denial-"))
  const env = { ProgramFiles: directory }
  const destination = uiAccessWorkerPath("0.0.0-test", env)
  try {
    for (const stage of ["mkdir", "copy"]) {
      const denial = Object.assign(new Error(`${stage} EPERM`), {
        code: "EPERM",
      })
      const calls = []
      await assert.rejects(
        installUiAccessWorker(
          "source.exe",
          "0.0.0-test",
          env,
          async (path) => {
            calls.push(path)
          },
          async () => {
            if (stage === "mkdir") throw denial
          },
          async () => {
            throw denial
          },
        ),
        (error) => {
          assert.equal(error.cause, denial)
          assert.ok(error.message.includes(destination))
          assert.match(
            error.message,
            /Rerun the SDK installation from an elevated terminal with CUA_DRIVER_USE_UIACCESS=1/u,
          )
          assert.doesNotMatch(error.message, /install\.ps1/u)
          return true
        },
      )
      assert.deepEqual(calls, ["source.exe"])
    }
    const enospc = Object.assign(new Error("mkdir ENOSPC"), { code: "ENOSPC" })
    await assert.rejects(
      installUiAccessWorker(
        "source.exe",
        "0.0.0-test",
        env,
        async () => {},
        async () => {
          throw enospc
        },
      ),
      (error) => error === enospc,
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// 【補足】既に配置済みのワーカーを再利用する場合の確認:
//   1. 配置済みファイルにも署名検証をやり直し（calls に配布元と配置先の 2 つ）、書き込み系は一切呼ばない。
//   2. 配置済みファイルの署名検証が失敗（HashMismatch）したら、そのエラーで失敗し、ファイルを上書きしない。
// 管理者領域にある既存 exe を検証せずに信用すると、差し替えられたバイナリを使ってしまう恐れがあるため。
test("installed UIAccess worker is reverified before reuse without writing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cua-installed-worker-"))
  const env = { ProgramFiles: directory }
  const destination = uiAccessWorkerPath("0.0.0-test", env)
  mkdirSync(join(directory, "Qwen", "CuaDriver", "0.0.0-test"), {
    recursive: true,
  })
  writeFileSync(destination, "installed worker")
  const calls = []
  const unexpectedWrite = async () => {
    throw new Error("must not write")
  }
  try {
    assert.equal(
      await installUiAccessWorker(
        "source.exe",
        "0.0.0-test",
        env,
        async (path) => {
          calls.push(path)
        },
        unexpectedWrite,
        unexpectedWrite,
      ),
      destination,
    )
    assert.deepEqual(calls, ["source.exe", destination])
    const invalid = new Error("HashMismatch")
    await assert.rejects(
      installUiAccessWorker(
        "source.exe",
        "0.0.0-test",
        env,
        async (path) => {
          if (path === destination) throw invalid
        },
        unexpectedWrite,
        unexpectedWrite,
      ),
      (error) => error === invalid,
    )
    assert.equal(readFileSync(destination, "utf8"), "installed worker")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
