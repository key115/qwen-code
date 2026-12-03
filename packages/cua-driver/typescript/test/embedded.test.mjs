import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

// 【補足】このファイルの役割: `@qwen-code/cua-sdk/embedded` サブパス（src/embedded.ts）が
// パッケージルートと「同じ」Rust/UniFFI 生成クラスを再エクスポートしているだけであること、
// および EmbeddedCuaDriverHost の入力検証（空のバイナリパス・危険な環境変数の拒否）が効いていることを確かめる。
// ネイティブライブラリ（libcua_driver_sdk.*）がステージされていない環境ではスキップされる。

const testDirectory = path.dirname(fileURLToPath(import.meta.url))
// 【補足】ライブラリ名と .native/ 配下のディレクトリ名は src/native-assets.ts の nativeTarget() と同じ規則。
// 存在確認（skip 判定）にだけ使う。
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
// 【補足】実在しなくてよいダミーのドライバーパス。オプション検証はプロセス起動前に行われるので、
// 実ファイルが無くても検証エラーだけを確認できる。
const exampleBinaryPath =
  process.platform === "win32"
    ? "C:\\example\\cua-driver.exe"
    : "/example/cua-driver"

test(
  "embedded subpath is the same generated Rust host as the SDK root",
  { skip: !existsSync(library) },
  async () => {
    const root = await import("@qwen-code/cua-sdk")
    const embedded = await import("@qwen-code/cua-sdk/embedded")

    // 【補足】assert.equal（strict 版なので === 比較）で、両方のエントリポイントのクラスが「同一オブジェクト」
    // であることを確かめる。別々に生成されたコピーだと instanceof 判定がずれるため、同一である必要がある。
    assert.equal(embedded.EmbeddedCuaDriverHost, root.EmbeddedCuaDriverHost)
    assert.equal(embedded.EmbeddedDriverHostOptions, root.EmbeddedDriverHostOptions)
    assert.equal(embedded.EmbeddedPermissionMode, root.EmbeddedPermissionMode)
    assert.throws(
      () => new embedded.EmbeddedCuaDriverHost("", "com.example.host"),
      error => error?.inner?.reason === "binary_path must not be empty",
    )

    // 【補足】セキュリティ検証: 子プロセスに渡す環境変数で CUA_DRIVER_PERMISSION_MODE=unrestricted を指定し、
    // 権限チェックを迂回しようとすると「safe allowlist（安全な許可リスト）」外として拒否されることを確かめる。
    // 【推測】承認の迂回は dangerouslyBypassApprovals のような明示的なオプションに限定する設計。
    assert.throws(
      () =>
        embedded.EmbeddedCuaDriverHost.withOptions(
          embedded.EmbeddedDriverHostOptions.new({
            binaryPath: exampleBinaryPath,
            hostBundleId: "com.example.host",
            approveSessionPolicy: false,
            dangerouslyBypassApprovals: false,
            environment: [
              embedded.EmbeddedEnvironmentVariable.new({
                name: "CUA_DRIVER_PERMISSION_MODE",
                value: "unrestricted",
              }),
            ],
            inheritStderr: false,
          }),
        ),
      error => error?.inner?.reason?.includes("safe allowlist") === true,
    )
  },
)
