import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

// 【補足】このファイルの役割: UniFFI で生成された Node 向けバインディング（`@qwen-code/cua-sdk`）が、
// 実際の Rust ネイティブライブラリを読み込んで動くことを確かめる統合テスト。3 つのテスト:
//   1. EmbeddedCuaDriverHost が起動した偽ドライバーの専用ソケットに CuaDriver.connect() でつながること。
//   2. 生成バインディングの各メソッド（verifyState / click など）が、Rust 側で JSON リクエストに変換されて
//      デーモン（test/native-daemon-fixture.mjs）へ正しく送られ、レスポンスが型付きオブジェクトに戻ること。
//   3. CuaDriver.create() でデーモン無しの「同一プロセス実行（Embedded モード）」ができること。
// ネイティブライブラリが無い環境ではスキップ（CI で必須にしたい場合は下の CUA_DRIVER_REQUIRE_UNIFFI を使う）。

const testDirectory = path.dirname(fileURLToPath(import.meta.url))
// 【補足】ライブラリ名・.native/ 配下のディレクトリ名は src/native-assets.ts の nativeTarget() と同じ規則。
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

// 【補足】CUA_DRIVER_REQUIRE_UNIFFI=1 のとき、ライブラリが無ければスキップではなく即失敗させる。
// ネイティブビルドを行う CI ジョブで、ステージ漏れによりテストが「全部スキップで成功」してしまうのを防ぐため。
if (process.env.CUA_DRIVER_REQUIRE_UNIFFI === "1" && !existsSync(library)) {
  throw new Error(`required staged UniFFI library is missing: ${library}`)
}

test(
  "embedded host supplies the private socket to the Rust SDK",
  { skip: process.platform === "win32" || !existsSync(library), timeout: 10_000 },
  async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "cua-driver-embedded-sdk-"))
    // 【補足】ファイル名にわざと空白を含め、パスのクォート処理が正しいかも確かめている【推測】。
    // 中身は electron-main-fixture.mjs と同じ形式の偽ドライバー（--socket で待ち受け、metadata と
    // ツール一覧に固定値で応答し、標準入力が閉じたら終了する）。
    const binaryPath = path.join(directory, "fake cua-driver")
    writeFileSync(
      binaryPath,
      `#!/usr/bin/env node
const net = require("node:net");
const fs = require("node:fs");
const args = process.argv.slice(2);
const socketPath = args[args.indexOf("--socket") + 1];
const hostBundleId = args[args.indexOf("--host-bundle-id") + 1];
const server = net.createServer(socket => {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", chunk => {
    buffer += chunk;
    if (!buffer.includes("\\n")) return;
    const request = JSON.parse(buffer.split("\\n", 1)[0]);
    const result = request.method === "metadata" ? {
      driver_version: "0.10.0",
      contract_version: "0.7.0",
      tools_list_schema_version: "1",
      capability_version: "1",
      mcp_protocol_version: "2025-06-18",
      pid: process.pid,
      embedded: true,
      host_bundle_id: hostBundleId,
    } : { tools: [{ name: "embedded_fixture" }] };
    socket.end(JSON.stringify({ ok: true, result }) + "\\n");
  });
});
server.listen(socketPath, () => fs.chmodSync(socketPath, 0o600));
process.stdin.resume();
process.stdin.on("end", () => server.close(() => process.exit(0)));
`,
    )
    chmodSync(binaryPath, 0o755)

    const { EmbeddedCuaDriverHost } = await import("@qwen-code/cua-sdk/embedded")
    const embedded = new EmbeddedCuaDriverHost(binaryPath, "com.example.t3")

    try {
      const connection = await embedded.start()
      const sdk = await import("@qwen-code/cua-sdk")
      const driver = sdk.CuaDriver.connect(connection.socketPath)
      assert.equal(driver.socketPath(), connection.socketPath)
      assert.deepEqual(JSON.parse(await driver.listToolsJson()), {
        tools: [{ name: "embedded_fixture" }],
      })
      driver.uniffiDestroy()
    } finally {
      await embedded.stop()
      rmSync(directory, { recursive: true, force: true })
    }
  },
)

test(
  "generated Node SDK bindings call the Rust daemon interface",
  { skip: process.platform === "win32" || !existsSync(library), timeout: 10_000 },
  async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "cua-driver-node-ffi-"))
    const socketPath = path.join(directory, "driver.sock")
    // 【補足】偽デーモンを現在の Node（process.execPath）で起動する。stdio の 4 番目に "ipc" を指定すると
    // 親子間で process.send() / "message" イベントによるメッセージ送受信ができる。
    const fixture = spawn(
      process.execPath,
      [path.join(testDirectory, "native-daemon-fixture.mjs"), socketPath],
      { stdio: ["ignore", "inherit", "inherit", "ipc"] },
    )
    // 【補足】2 段階の Promise:
    //   readyPromise: 偽デーモンが待ち受けを開始した（{ ready: true } を受信した）時点で解決。
    //   requestsPromise: その後、デーモンが受け取ったリクエストを 2 件集めた時点で解決。
    // 先にリスナーを登録しておくことで、メッセージの取りこぼし（競合）を防ぐ。
    const readyPromise = new Promise((resolve, reject) => {
      fixture.on("error", reject)
      fixture.on("message", (message) => {
        if (message.ready) resolve(null)
      })
    })
    const requests = []
    const requestsPromise = readyPromise.then(
      () =>
        new Promise((resolve, reject) => {
          fixture.on("error", reject)
          fixture.on("message", (message) => {
            if (message.request) requests.push(message.request)
            if (requests.length === 2) resolve(requests)
          })
        }),
    )

    try {
      await readyPromise
      assert.equal(existsSync(socketPath), true)
      const sdk = await import("@qwen-code/cua-sdk")
      const {
        ActionEffect,
        ActionRoute,
        ClickButton,
        ClickInput,
        CuaDriver,
        DesktopScope,
        StatePredicate,
        VerificationStatus,
        VerifyStateInput,
        WindowPredicate,
      } = sdk
      // 【補足】公開 API の範囲確認: 旧 MCP ファサード（StdioMcpTransport）は公開されておらず、
      // 内部用サブパス（/sdk, /native）は package.json の exports に無いので import できないこと
      // （ERR_PACKAGE_PATH_NOT_EXPORTED）。内部構造に依存した利用を防ぐ。
      assert.equal("StdioMcpTransport" in sdk, false)
      await assert.rejects(
        import("@qwen-code/cua-sdk/sdk"),
        error => error?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED",
      )
      await assert.rejects(
        import("@qwen-code/cua-sdk/native"),
        error => error?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED",
      )
      // 【補足】デーモン互換接続でドライバーを作り、主要メソッドがすべて関数として生えていることを確認する。
      const driver = CuaDriver.connect(socketPath)
      const expectedMethods = [
        "startSession",
        "escalateSession",
        "getSession",
        "listSessions",
        "getSessionState",
        "endSession",
        "getDesktopState",
        "getScreenSize",
        "getCursorPosition",
        "moveCursor",
        "click",
        "drag",
        "scroll",
        "typeText",
        "pressKey",
        "hotkey",
        "verifyState",
      ]
      assert.equal(
        expectedMethods.every((name) => typeof driver[name] === "function"),
        true,
      )
      // 【補足】UniFFI のレコード型は `Xxx.new({...})` で生成する。Rust の u64 は JS の BigInt
      // （`123n` のように末尾 n を付けたリテラル）で渡す。
      const verificationResult = await driver.verifyState(
        VerifyStateInput.new({
          pid: 123n,
          windowId: 456n,
          expect: [
            StatePredicate.new({
              window: WindowPredicate.new({ exists: true }),
            }),
          ],
          session: "node-run",
          timeoutMs: 0n,
          stableSamples: 1n,
          includeScreenshot: true,
        }),
      )
      const actionResult = await driver.click(
        ClickInput.new({
          x: 12,
          y: 34,
          scope: DesktopScope.Desktop,
          session: "node-run",
          button: ClickButton.Left,
          count: 1,
        }),
      )
      await requestsPromise
      driver.uniffiDestroy()

      // 【補足】レスポンス側の検証: verify_state の結果は verification に、click の結果は action に入り、
      // もう一方は undefined になること（旧形式の verified フィールドは無いこと）。
      // リクエスト側の検証: JS の camelCase（windowId, timeoutMs）が Rust 経由で snake_case
      // （window_id, timeout_ms）の JSON になり、BigInt が数値に、enum が文字列（"desktop", "left"）に
      // 変換され、client_kind に "typescript_sdk" が付くこと。
      assert.equal(verificationResult.text, "node ffi")
      assert.equal(verificationResult.images[0].mimeType, "image/png")
      assert.equal(verificationResult.action, undefined)
      assert.equal(verificationResult.verification.status, VerificationStatus.Satisfied)
      assert.equal(actionResult.verification, undefined)
      assert.equal(actionResult.action.effect, ActionEffect.Unverifiable)
      assert.equal(actionResult.action.route, ActionRoute.GlobalInput)
      assert.equal("verified" in actionResult, false)
      assert.equal(requests[0].name, "verify_state")
      assert.deepEqual(requests[0].args, {
        pid: 123,
        window_id: 456,
        expect: [{ window: { exists: true } }],
        session: "node-run",
        timeout_ms: 0,
        stable_samples: 1,
        include_screenshot: true,
      })
      assert.equal(requests[0].client_kind, "typescript_sdk")
      assert.equal(requests[1].name, "click")
      assert.deepEqual(requests[1].args, {
        x: 12,
        y: 34,
        scope: "desktop",
        session: "node-run",
        button: "left",
        count: 1,
      })
    } finally {
      // 【補足】テストが途中で失敗しても偽デーモンと一時ディレクトリを必ず片付ける。
      fixture.kill()
      rmSync(directory, { recursive: true, force: true })
    }
  },
)

// 【補足】CuaDriver.create(undefined) はデーモンにつながず、このプロセス内で Rust ランタイムを動かす。
// そのため socketPath は空文字、metadata の pid は自プロセスの PID、embedded は true になる。
// shutdown() 後は isAvailable() が false になることも確認する。Windows でも実行される（ソケット不要のため）。
test(
  "generated Node SDK can own the runtime in process",
  { skip: !existsSync(library), timeout: 10_000 },
  async () => {
    const { CuaDriver, DriverExecutionMode } = await import("@qwen-code/cua-sdk")
    const driver = CuaDriver.create(undefined)
    try {
      assert.equal(driver.executionMode(), DriverExecutionMode.Embedded)
      assert.equal(driver.socketPath(), "")
      assert.equal(driver.isAvailable(), true)
      const metadata = await driver.metadata()
      assert.equal(metadata.embedded, true)
      assert.equal(metadata.pid, process.pid)
      await driver.shutdown()
      assert.equal(driver.isAvailable(), false)
    } finally {
      driver.uniffiDestroy()
    }
  },
)
