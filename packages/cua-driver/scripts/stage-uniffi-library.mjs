#!/usr/bin/env node

// 【補足】このファイルの役割: ビルド済みの SDK 共有ライブラリ（cargo build --release -p cua-driver-sdk の成果物）を、
// ローカル開発・テスト用に Python / TypeScript パッケージ内の所定の場所へ配置（ステージング）する。
// 呼び出し元: typescript/package.json の `stage:uniffi` スクリプト。
// 配置先:
//   - python/src/cua_driver/<ライブラリ>（Python バインディングが読み込む）
//   - typescript/.native/<OS-アーキテクチャ>/（typescript/src/native-assets.ts がここを探す）
//     Windows では UIA ワーカー実行ファイル（qwen-cua-driver-uia.exe）も一緒に置き、
//     build-node-runtime.mjs で N-API ランタイム（cua_driver_node_runtime.node）もビルドしてここに出力する。
import { spawnSync } from "node:child_process"

import { copyFileSync, existsSync, mkdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const driverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const file =
  process.platform === "darwin"
    ? "libcua_driver_sdk.dylib"
    : process.platform === "win32"
      ? "cua_driver_sdk.dll"
      : "libcua_driver_sdk.so"
const source = join(driverRoot, "rust", "target", "release", file)
if (!existsSync(source)) {
  throw new Error(`missing ${source}; build cua-driver-sdk --release first`)
}

const destinations = [join(driverRoot, "python", "src", "cua_driver", file)]
for (const destination of destinations) {
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(source, destination)
  console.log(`staged ${destination}`)
}

// 【補足】Node の platform/arch から配置先ディレクトリ名を決める。macOS は arm64/x64 どちらでも
// ユニバーサルバイナリ用の "darwin-universal" を使う。対応外の組み合わせはエラー。
const nativeKey = (() => {
  if (process.platform === "darwin" && ["arm64", "x64"].includes(process.arch))
    return "darwin-universal"
  if (process.platform === "win32" && ["arm64", "x64"].includes(process.arch))
    return `windows-${process.arch === "x64" ? "x86_64" : "arm64"}`
  if (process.platform === "linux" && ["arm64", "x64"].includes(process.arch))
    return `linux-${process.arch === "x64" ? "x86_64" : "arm64"}`
  throw new Error(`unsupported Node platform ${process.platform}/${process.arch}`)
})()
const localNative = join(driverRoot, "typescript", ".native", nativeKey)
mkdirSync(localNative, { recursive: true })
copyFileSync(source, join(localNative, file))
if (process.platform === "win32") {
  const workerSource = join(driverRoot, "rust", "target", "release", "cua-driver-uia.exe")
  if (!existsSync(workerSource)) {
    throw new Error(`missing ${workerSource}; build cua-driver-uia --release first`)
  }
  copyFileSync(workerSource, join(localNative, "qwen-cua-driver-uia.exe"))
}
const runtime = join(localNative, "cua_driver_node_runtime.node")
const runtimeBuild = spawnSync(
  process.execPath,
  [join(driverRoot, "scripts", "build-node-runtime.mjs"), "--output", runtime],
  { stdio: "inherit" },
)
if (runtimeBuild.error) throw runtimeBuild.error
if (runtimeBuild.status !== 0) {
  throw new Error(`Node runtime build exited with status ${runtimeBuild.status}`)
}
console.log(`staged local Node native payload ${localNative}`)
