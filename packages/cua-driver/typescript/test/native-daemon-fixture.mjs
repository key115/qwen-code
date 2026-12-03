import net from "node:net"

// 【補足】このファイルの役割: 本物の cua-driver デーモンの代わりをする「偽デーモン」。
// test/native-loader.test.mjs の "generated Node SDK bindings call the Rust daemon interface" テストが
// `node native-daemon-fixture.mjs <ソケットパス>` で子プロセス起動（IPC チャネル付き）する。
// Rust SDK（CuaDriver.connect）が送ってくる改行区切り JSON リクエストを受け、固定のレスポンスを返す。
// 受け取ったリクエストは process.send() で親（テスト）へ転送し、テスト側で「SDK が正しい JSON を
// 組み立てたか」（引数名の snake_case 変換や client_kind など）を検証できるようにしている。

// 【補足】第 1 引数が Unix ドメインソケットのパス（argv[0] は node、argv[1] はこのスクリプト）。
const socketPath = process.argv[2]
if (!socketPath) throw new Error("missing socket path")

// 【補足】metadata 以外のツール呼び出しを 2 件（verify_state と click）処理したらサーバーを閉じる。
let completedCalls = 0
// 【補足】1 接続 = 1 リクエスト / 1 レスポンスのプロトコル。データは分割されて届き得るので、
// 改行が来るまでバッファにためてから JSON として解釈する。
const server = net.createServer((connection) => {
  let buffer = ""
  connection.setEncoding("utf8")
  connection.on("data", (chunk) => {
    buffer += chunk
    const newline = buffer.indexOf("\n")
    if (newline < 0) return
    const request = JSON.parse(buffer.slice(0, newline))
    // 【補足】接続直後の互換性確認（ハンドシェイク）。contract_version などが SDK の想定と合わないと
    // SDK 側が接続を拒否するので、互換性のある値を返す。embedded: false は「独立デーモン」であることを示す。
    if (request.method === "metadata") {
      connection.end(
        `${JSON.stringify({
          ok: true,
          result: {
            driver_version: "0.12.6",
            contract_version: "0.7.0",
            tools_list_schema_version: "1",
            capability_version: "1",
            mcp_protocol_version: "2025-06-18",
            pid: process.pid,
            embedded: false,
            host_bundle_id: null,
          },
        })}\n`,
      )
      return
    }
    // 【補足】`process.send?.(...)` は IPC 付きで起動されたときだけ存在するメソッドを、存在すれば呼ぶ書き方。
    process.send?.({ request })
    // 【補足】ツール名に応じて structuredContent を変える。verify_state なら「検証結果」、
    // それ以外（click）なら「操作結果（効果は検証不能、グローバル入力経由）」を返し、
    // SDK がそれぞれを result.verification / result.action に振り分けるかをテスト側で確認する。
    // content には MCP 形式のテキストと画像（base64 の "cG5n" = "png"）を入れる。
    const structuredContent =
      request.name === "verify_state"
        ? {
            status: "satisfied",
            stable: true,
            elapsed_ms: 12,
            samples: 2,
            predicates: [],
          }
        : {
            effect: "unverifiable",
            route: "global_input",
            delivery: { mode: "not_applicable" },
          }
    connection.end(
      `${JSON.stringify({
        ok: true,
        result: {
          content: [
            { type: "text", text: "node ffi" },
            { type: "image", mimeType: "image/png", data: "cG5n" },
          ],
          structuredContent,
          isError: false,
        },
      })}\n`,
    )
    completedCalls += 1
    if (completedCalls === 2) server.close()
  })
})

// 【補足】待ち受け開始を親へ通知する。テスト側はこの { ready: true } を待ってから接続する（起動競合の防止）。
server.listen(socketPath, () => process.send?.({ ready: true }))
