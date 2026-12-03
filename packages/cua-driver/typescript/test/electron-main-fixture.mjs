import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

// 【補足】このファイルの役割: テスト本体ではなく、Electron のメインプロセスとして起動される「検証用スクリプト」。
// test/electron-main.test.mjs が `electron electron-main-fixture.mjs`（Linux では xvfb-run 経由）で起動し、
// このスクリプトが最後に標準出力へ 1 行の JSON（検証結果）を書き出す。テスト側はその JSON を assert する。
// 確認したいこと: Electron に同梱された Node（Node.js 本体とは ABI が異なる）の中でも、
// `@qwen-code/cua-sdk/embedded` の EmbeddedCuaDriverHost が子プロセスのドライバーを起動・接続・停止でき、
// 停止後や起動失敗時にソケットファイルと子プロセスが確実に後片付けされること。
// 【補足】本物の cua-driver バイナリの代わりに、下で書き出す偽ドライバー（Node スクリプト）を使う。

// 【補足】偽ドライバーを置く一時ディレクトリ。最後の finally で丸ごと削除する。
const directory = mkdtempSync(path.join(os.tmpdir(), "cua-driver-electron-host-"))
const binaryPath = path.join(directory, "generic-driver-host")
const packageVersion = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version

// 【補足】偽ドライバー（generic-driver-host）の中身を書き出す。シバン `#!/usr/bin/env node` 付きの
// 実行可能ファイルとして EmbeddedCuaDriverHost（Rust 側）から子プロセスとして起動される。動作:
//   1. 引数 --socket で渡された Unix ドメインソケットのパスで待ち受ける（権限 0600 = 所有者のみ）。
//   2. 自分の PID を "<host-bundle-id>.pid" に書き出す（後でテスト側が「本当にこの子プロセスか」を照合する）。
//   3. 改行区切り JSON のリクエストを 1 件受け、method が "metadata" ならバージョン情報を、
//      それ以外（ツール一覧要求）なら { tools: [{ name: "electron_fixture" }] } を返す。
//   4. host-bundle-id が ".failure" で終わるときは contract_version を "incompatible" にして、
//      ホスト側のバージョン互換チェックをわざと失敗させる（失敗時の後片付け検証用）。
//   5. 標準入力が閉じられたら（＝親のホストが停止したら）サーバーを閉じて終了する。
// 【補足】テンプレートリテラル内の `\\n` は、書き出されたファイル上では `\n`（改行文字のエスケープ）になる。
writeFileSync(
  binaryPath,
  `#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const args = process.argv.slice(2);
const socketPath = args[args.indexOf("--socket") + 1];
const hostBundleId = args[args.indexOf("--host-bundle-id") + 1];
fs.writeFileSync(path.join(path.dirname(process.argv[1]), hostBundleId + ".pid"), String(process.pid));
const server = net.createServer(socket => {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", chunk => {
    buffer += chunk;
    if (!buffer.includes("\\n")) return;
    const request = JSON.parse(buffer.split("\\n", 1)[0]);
    const result = request.method === "metadata" ? {
      driver_version: ${JSON.stringify(packageVersion)},
      contract_version: hostBundleId.endsWith(".failure") ? "incompatible" : "0.7.0",
      tools_list_schema_version: "1",
      capability_version: "1",
      mcp_protocol_version: "2025-06-18",
      pid: process.pid,
      embedded: true,
      host_bundle_id: hostBundleId,
    } : { tools: [{ name: "electron_fixture" }] };
    socket.end(JSON.stringify({ ok: true, result }) + "\\n");
  });
});
server.listen(socketPath, () => fs.chmodSync(socketPath, 0o600));
process.stdin.resume();
process.stdin.on("end", () => server.close(() => process.exit(0)));
`,
)
chmodSync(binaryPath, 0o755)

// 【補足】`process.kill(pid, 0)` はシグナルを送らずに「そのプロセスが存在するか」だけを確かめる慣用句。
// 存在しなければ ESRCH 例外になるので false を返す。それ以外（EPERM 等）は想定外なので再送出する。
const processExists = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === "ESRCH") return false
    throw error
  }
}

// 【補足】子プロセスの終了を最大 40 回 × 25ms（約 1 秒）ポーリングして待つ。終了していれば true。
const waitForExit = async (pid) => {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (!processExists(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return !processExists(pid)
}

// 【補足】ここから検証本体。成功ケース → 失敗ケースの順に実行し、結果を result オブジェクトに集める。
// SDK は動的 import（`await import(...)`）で読み込む。ネイティブライブラリの読み込み失敗も
// catch で拾い、スタックトレースを stderr に出して終了コード 1 にするため。
try {
  const { EmbeddedCuaDriverHost, EmbeddedDriverHostState } = await import(
    "@qwen-code/cua-sdk/embedded"
  )
  // 【補足】成功ケース: 偽ドライバーを起動し、返ってきた接続情報（ソケットパス・PID・MCP 起動コマンド）を使って
  // CuaDriver.connect() でつなぎ、ツール一覧を取得できるかを確かめる。
  // uniffiDestroy() は UniFFI 生成オブジェクトが持つ Rust 側メモリを明示的に解放するメソッド
  // （JS の GC 任せにせず、Java の close() のように使い終わったら呼ぶ）。
  const host = new EmbeddedCuaDriverHost(binaryPath, "com.example.electron-host")
  const connection = await host.start()
  const socketPath = connection.socketPath
  const pid = connection.pid
  const { CuaDriver } = await import("@qwen-code/cua-sdk")
  const driver = CuaDriver.connect(socketPath)
  const tools = JSON.parse(await driver.listToolsJson())
  driver.uniffiDestroy()
  const result = {
    versions: {
      electron: process.versions.electron,
      node: process.versions.node,
      package: packageVersion,
    },
    connection: {
      driverVersion: connection.driverVersion,
      // 【補足】ソケットが OS の一時ディレクトリ配下の "qwen-cua-" で始まる専用名で作られていること
      // （他ユーザーや他アプリと共有される固定パスではないこと）を確認する。
      socketPathIsPrivate:
        socketPath.startsWith(os.tmpdir()) &&
        path.basename(socketPath).startsWith("qwen-cua-"),
      pidMatchesChild: Number(readFileSync(path.join(directory, "com.example.electron-host.pid"), "utf8")) === pid,
      stateIsReady: host.state() === EmbeddedDriverHostState.Ready,
      mcpCommand: connection.mcp.command,
      mcpArgs: connection.mcp.args,
      tools,
    },
  }
  // 【補足】停止後にソケットファイルが削除され、子プロセスが終了していることを記録する。
  await host.stop()
  host.uniffiDestroy()
  result.cleanup = {
    socketRemoved: !existsSync(socketPath),
    childExited: await waitForExit(pid),
  }

  // 【補足】失敗ケース: bundle id 末尾 ".failure" で偽ドライバーに非互換バージョンを返させ、start() を失敗させる。
  // 失敗しても「状態が Stopped に戻る」「ソケットが残らない」「起動済みの子プロセスが終了する」ことを確かめる
  // （起動途中で失敗したときに子プロセスやソケットがリークしないかの検証）。
  // エラーは UniFFI のエラー型で、理由文字列は error.inner.reason に入る（無ければ message を使う）。
  const failingHost = new EmbeddedCuaDriverHost(binaryPath, "com.example.electron-host.failure")
  let failureCode
  try {
    await failingHost.start()
  } catch (error) {
    failureCode = error?.inner?.reason ?? error?.message
  }
  const failurePid = Number(
    readFileSync(path.join(directory, "com.example.electron-host.failure.pid"), "utf8"),
  )
  const failedSocket = failingHost.connection()?.socketPath
  result.failureCleanup = {
    rejected: typeof failureCode === "string" && failureCode.length > 0,
    stateIsStopped: failingHost.state() === EmbeddedDriverHostState.Stopped,
    socketRemoved: failedSocket === undefined || !existsSync(failedSocket),
    childExited: await waitForExit(failurePid),
  }
  await failingHost.stop()
  failingHost.uniffiDestroy()
  // 【補足】テスト側は stdout の最終行を JSON.parse するので、結果は必ず 1 行で出力する。
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  process.stderr.write(`${error?.stack ?? error}\n`)
  process.exitCode = 1
} finally {
  rmSync(directory, { recursive: true, force: true })
}

// 【補足】成功・失敗どちらでも、設定済みの終了コードで Electron プロセスを明示的に終了させる。
// 【推測】Electron のメインプロセスはスクリプト末尾に達しても自動では終了しないため、これが無いと
// テスト側の spawn がタイムアウトまで終わらない。
process.exit(process.exitCode ?? 0)
