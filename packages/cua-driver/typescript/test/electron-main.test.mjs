import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

// 【補足】このファイルの役割: Electron のメインプロセス内で `@qwen-code/cua-sdk/embedded` が正しく動くかを
// 確かめる統合テスト。実際の検証処理は test/electron-main-fixture.mjs にあり、このテストはそれを
// Electron で子プロセスとして起動し、最後に出力された JSON の中身を assert するだけ。
// 【補足】Electron には Node.js とは別ビルドの Node が埋め込まれているため、ネイティブアドオン（.node）が
// Electron でも読み込めるか・子プロセスの後片付けが効くかを、通常の Node でのテストとは別に確認する必要がある。

const testDirectory = path.dirname(fileURLToPath(import.meta.url))
// 【補足】devDependencies でインストールされた electron 実行ファイル。無ければテストはスキップされる。
const electron = path.resolve(testDirectory, "../node_modules/.bin/electron")
// 【補足】OS ごとの Rust 共有ライブラリのファイル名と、.native/ 配下のサブディレクトリ名（cacheKey）。
// src/native-assets.ts の nativeTarget() と同じ命名規則をテスト側でも再現している。
// 環境変数 QWEN_CUA_SDK_NATIVE_DIR があればそちらを優先する（CI でビルド済み成果物を指す場合など）。
const libraryName =
  process.platform === "darwin"
    ? "libcua_driver_sdk.dylib"
    : process.platform === "win32"
      ? "cua_driver_sdk.dll"
      : "libcua_driver_sdk.so"
const nativeKey =
  process.platform === "darwin"
    ? "darwin-universal"
    : process.platform === "win32"
      ? `windows-${process.arch === "x64" ? "x86_64" : "arm64"}`
      : `linux-${process.arch === "x64" ? "x86_64" : "arm64"}`
const library = process.env.QWEN_CUA_SDK_NATIVE_DIR
  ? path.resolve(process.env.QWEN_CUA_SDK_NATIVE_DIR, libraryName)
  : path.resolve(testDirectory, "../.native", nativeKey, libraryName)
const packageVersion = JSON.parse(
  readFileSync(path.resolve(testDirectory, "../package.json"), "utf8"),
).version

// 【補足】node:test の test(名前, オプション, 本体)。skip 条件: Windows（偽ドライバーが Unix ソケット前提）、
// electron 未インストール、ネイティブライブラリ未ステージ（ソースからビルドしていない）のいずれか。
// Electron の起動は遅いので timeout を 60 秒にしている。
test(
  "Electron main receives embedded connection values and cleans up lifecycle",
  {
    skip:
      process.platform === "win32" ||
      !existsSync(electron) ||
      !existsSync(library),
    timeout: 60_000,
  },
  async () => {
    // 【補足】Linux の CI には画面（X サーバー）が無いので、xvfb-run で仮想ディスプレイを用意して Electron を起動する。
    // `-a` は空いているディスプレイ番号を自動選択、`--no-sandbox` は CI コンテナで Chromium のサンドボックスが
    // 使えないための指定。
    const command = process.platform === "linux" ? "xvfb-run" : electron
    const args = process.platform === "linux"
      ? ["-a", electron, "--no-sandbox", path.join(testDirectory, "electron-main-fixture.mjs")]
      : [path.join(testDirectory, "electron-main-fixture.mjs")]
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk })
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk })
    const code = await new Promise((resolve, reject) => {
      child.on("error", reject)
      child.on("exit", resolve)
    })

    // 【補足】失敗時に原因が分かるよう、assert のメッセージに子プロセスの stdout/stderr を全部載せる。
    // フィクスチャの検証結果は stdout の最終行の JSON（Electron 自身のログが前に混ざってもよいように最終行を使う）。
    // 以降の assert の意味:
    //   - versions: 想定した Electron 版で動いたこと、SDK とドライバーのバージョンが一致すること。
    //   - connection: 専用ソケット・正しい子プロセス PID・Ready 状態・MCP 起動コマンド（`mcp --embedded`）。
    //   - cleanup / failureCleanup: 正常停止時と起動失敗時の両方で、ソケット削除と子プロセス終了ができていること。
    assert.equal(code, 0, `stdout:\n${stdout}\nstderr:\n${stderr}`)
    const result = JSON.parse(stdout.trim().split("\n").at(-1))
    assert.equal(result.versions.electron, "43.2.0")
    assert.equal(result.versions.package, packageVersion)
    assert.equal(result.connection.driverVersion, packageVersion)
    assert.equal(result.connection.socketPathIsPrivate, true)
    assert.equal(result.connection.pidMatchesChild, true)
    assert.equal(result.connection.stateIsReady, true)
    assert.equal(result.connection.mcpCommand.endsWith("generic-driver-host"), true)
    assert.equal(result.connection.mcpArgs.includes("mcp"), true)
    assert.equal(result.connection.mcpArgs.includes("--embedded"), true)
    assert.deepEqual(result.connection.tools, { tools: [{ name: "electron_fixture" }] })
    assert.deepEqual(result.cleanup, { socketRemoved: true, childExited: true })
    assert.deepEqual(result.failureCleanup, {
      rejected: true,
      stateIsStopped: true,
      socketRemoved: true,
      childExited: true,
    })
  },
)
