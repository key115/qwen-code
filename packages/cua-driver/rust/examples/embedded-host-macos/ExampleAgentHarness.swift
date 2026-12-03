// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

// ExampleAgentHarness — minimal reference host for embedding cua-driver.
// Mirrored verbatim in Skills/cua-driver/EMBEDDING.md ("Minimal host
// example") — keep the two in sync.
//
// Runs the one-grant demo sequence from EMBEDDING.md end to end:
//   1. Requests Accessibility + Screen Recording AS THE HOST (the only
//      prompts the user ever sees), then
//   2. spawns an embedded cua-driver daemon plus its stdio MCP proxy and
//      verifies attribution, takes a background screenshot,
//      reads a background app's window state, and glides the agent-cursor
//      overlay — with zero driver-side prompts.
//
// Launched via `open` (see demo.sh) the app has no terminal, so all
// output also goes to /tmp/cua-embedded-demo.log.
// ExampleAgentHarness は、cua-driver を組み込むための最小構成の参照用ホスト。
// Skills/cua-driver/EMBEDDING.md の「Minimal host example」に
// 全文をそのまま掲載している。両方を同期すること。
//
// EMBEDDING.md で説明する、ホストへの許可だけで動くデモを最後まで実行する。
//   1. ホスト自身がアクセシビリティと画面収録の許可を要求する。
//      利用者が目にする許可プロンプトはこれだけである。
//   2. 組み込みの cua-driver デーモンと標準入出力の MCP プロキシを起動し、
//      権限がホストに帰属することを確認する。背面のスクリーンショットを撮り、
//      バックグラウンドのアプリのウィンドウ状態を読み、エージェントカーソルの
//      オーバーレイを滑らかに移動する。ドライバー側のプロンプトは表示されない。
//
// `open` で起動するとアプリにはターミナルがないため（demo.sh を参照）、
// すべての出力を /tmp/cua-embedded-demo.log にも書き込む。
//
// 【補足】このファイルの役割: macOS アプリ（ホスト）に cua-driver を組み込む方法を示すサンプル。
// macOS の権限（アクセシビリティ、画面収録）はアプリ単位で付与されるため、ドライバーを別アプリとして
// 動かすと利用者は二重に許可を求められる。ホストが「直接の子プロセス」としてドライバーを起動すると、
// macOS の責任プロセス（responsible process）の仕組みで子もホストの権限を使えるので、許可は 1 回で済む。
// 同じディレクトリの demo.sh がこのファイルをアプリとしてビルドし `open` で起動する。
// 構成: ホスト → `qwen-cua-driver serve --embedded`（デーモン、UNIX ソケットで待ち受け）
//       ホスト → `qwen-cua-driver mcp --embedded`（stdio の MCP プロキシ。ソケット経由でデーモンに中継）
// 【注意】冒頭の英語コメントのとおり EMBEDDING.md にこのコードが全文掲載されているため、
// このファイルに追加した日本語コメントは EMBEDDING.md 側には反映されていない。

import Foundation
import ApplicationServices
import CoreGraphics

let logPath = "/tmp/cua-embedded-demo.log"
FileManager.default.createFile(atPath: logPath, contents: nil)
let logFile = FileHandle(forWritingAtPath: logPath)!
// 【補足】標準出力とログファイルの両方に 1 行書く。
func log(_ line: String) {
    print(line)
    logFile.write((line + "\n").data(using: .utf8)!)
}

// 1. Request both grants AS THE HOST — the only prompts in the whole flow.
// 1. ホスト自身が二つの許可を求める。この手順全体でプロンプトを表示するのはここだけ。
let axOpts = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
let ax = AXIsProcessTrustedWithOptions(axOpts)
let sr = CGRequestScreenCaptureAccess()
log("host grants — accessibility: \(ax), screen recording: \(sr)")
// Keep going even without grants: the run registers BOTH rows in one pass
// (the AX request above, plus — on newer macOS, where the app only appears
// in the Screen Recording pane after a real ScreenCaptureKit attempt — the
// embedded driver's live probe below, registered as THE HOST, which is the
// point of embedding). Grant both in one Settings visit, then re-run.
// 許可がまだなくても続行し、一度の実行で設定画面に両方の項目を登録する。
// アクセシビリティは上の AX 要求で登録する。新しい macOS では、ScreenCaptureKit を
// 実際に使って初めて「画面収録」にアプリが表示されるため、下で組み込みドライバーに
// 実際の取得を試させる。ここでホストとして登録されることが組み込みの目的である。
// システム設定を開いて両方を許可し、もう一度実行する。
if !ax || !sr {
    log("after this run: grant the missing item(s) in System Settings, then re-run")
}

// 2. Spawn the daemon as a DIRECT child (never via `open`/NSWorkspace —
//    that breaks responsibility inheritance), then attach an MCP proxy.
// 2. デーモンを直接の子プロセスとして起動し、MCP プロキシを接続する。`open` や
//    NSWorkspace 経由で起動すると責任主体の継承が途切れるため、ここでは使わない。
let driverPath = ProcessInfo.processInfo.environment["CUA_DRIVER_PATH"]
    ?? "/usr/local/bin/qwen-cua-driver"
let socketPath = "/tmp/cua-embedded-\(ProcessInfo.processInfo.processIdentifier).sock"
var env = ProcessInfo.processInfo.environment
env["CUA_DRIVER_EMBEDDED"] = "1"
env["CUA_DRIVER_HOST_BUNDLE_ID"] = Bundle.main.bundleIdentifier ?? ""

let daemon = Process()
daemon.executableURL = URL(fileURLWithPath: driverPath)
daemon.arguments = ["serve", "--embedded", "--socket", socketPath]
daemon.environment = env
daemon.standardOutput = logFile
daemon.standardError = logFile
try daemon.run()

// 【補足】デーモンが UNIX ソケットファイルを作るまで最大 10 秒、50ms 間隔で待つ（起動完了の目印）。
// 作られなければデーモンを止めて異常終了する。
let deadline = Date().addingTimeInterval(10)
while !FileManager.default.fileExists(atPath: socketPath) && Date() < deadline {
    Thread.sleep(forTimeInterval: 0.05)
}
guard FileManager.default.fileExists(atPath: socketPath) else {
    log("embedded daemon did not create \(socketPath)")
    daemon.terminate()
    exit(1)
}

let driver = Process()
driver.executableURL = URL(fileURLWithPath: driverPath)
driver.arguments = ["mcp", "--embedded", "--socket", socketPath]
driver.environment = env
let toDriver = Pipe(), fromDriver = Pipe()
driver.standardInput = toDriver
driver.standardOutput = fromDriver
try driver.run()

// 3. Line-delimited JSON-RPC 2.0 over the child's stdio.
// 3. 子の標準入出力で、改行区切りの JSON-RPC 2.0 メッセージをやり取りする。
// 【補足】MCP（Model Context Protocol）はこの形式でツール呼び出しを行う。
// send は JSON を 1 行で書き込み、readMessage は改行が来るまでバッファに貯めて 1 行ずつ JSON として解釈する。
// call は "tools/call" リクエストを送り、同じ id の応答が来るまで（通知などは読み飛ばして）待つ。
var buffer = Data()
func send(_ obj: [String: Any]) {
    var data = try! JSONSerialization.data(withJSONObject: obj)
    data.append(0x0A)
    toDriver.fileHandleForWriting.write(data)
}
func readMessage() -> [String: Any] {
    while true {
        if let nl = buffer.firstIndex(of: 0x0A) {
            let line = buffer.subdata(in: buffer.startIndex..<nl)
            buffer.removeSubrange(buffer.startIndex...nl)
            if line.isEmpty { continue }
            return (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] ?? [:]
        }
        let chunk = fromDriver.fileHandleForReading.availableData
        if chunk.isEmpty { log("driver exited unexpectedly"); exit(1) }
        buffer.append(chunk)
    }
}
var nextId = 0
func call(_ tool: String, _ args: [String: Any] = [:]) -> [String: Any] {
    nextId += 1
    send(["jsonrpc": "2.0", "id": nextId, "method": "tools/call",
          "params": ["name": tool, "arguments": args]])
    while true {
        let msg = readMessage()
        if msg["id"] as? Int == nextId {
            if let error = msg["error"] as? [String: Any] {
                log("RPC error for \(tool): \(error)")
            }
            return msg["result"] as? [String: Any] ?? [:]
        }
    }
}

// 【補足】MCP のハンドシェイク: initialize リクエスト → 応答を読む → notifications/initialized 通知を送る。
// これが済むまでツール呼び出し（tools/call）は受け付けられない。
nextId += 1
send(["jsonrpc": "2.0", "id": nextId, "method": "initialize", "params": [
    "protocolVersion": "2024-11-05", "capabilities": [:],
    "clientInfo": ["name": "ExampleAgentHarness", "version": "0.1"]]])
_ = readMessage()
send(["jsonrpc": "2.0", "method": "notifications/initialized"])
log("embedded cua-driver daemon + proxy started (\(driverPath)) — no driver prompt should have appeared")

// 4. check_permissions must report attribution "host" and never prompt.
// 4. check_permissions が権限の帰属先として "host" を返し、プロンプトを出さないことを確認する。
let perms = call("check_permissions")
let structured = perms["structuredContent"] as? [String: Any] ?? [:]
let source = structured["source"] as? [String: Any] ?? [:]
let attribution = source["attribution"] as? String ?? "?"
log("check_permissions — attribution: \(attribution) (want: host), " +
    "capturable: \(structured["screen_recording_capturable"] ?? "?")")

// 5. Background AX read + window screenshot — proves both grants
//    inherited without focusing anything. launch_app resolves pid +
//    windows without foregrounding; get_window_state returns the AX
//    element tree AND a screenshot of the (background) window.
// 5. 背面の AX 情報とウィンドウ画像を取得し、フォーカスを変えずに両方の許可が
//    継承されたことを確かめる。launch_app はアプリを前面に出さずに PID と
//    ウィンドウを特定し、get_window_state は AX 要素ツリーと、背面にある
//    そのウィンドウのスクリーンショットを両方返す。
let launch = call("launch_app", ["bundle_id": "com.apple.finder"])
let launched = launch["structuredContent"] as? [String: Any] ?? [:]
let pid = launched["pid"] as? Int ?? 0
let windows = launched["windows"] as? [[String: Any]] ?? []
let windowId = windows.first?["window_id"] as? Int ?? 0
log("launch_app(Finder) — pid: \(pid), windows: \(windows.count)")

let state = call("get_window_state", ["pid": pid, "window_id": windowId])
let images = (state["content"] as? [[String: Any]] ?? [])
    .filter { $0["type"] as? String == "image" }
let hasTree = (state["structuredContent"] as? [String: Any])?["elements"] != nil
log("get_window_state(Finder) — tree: \(hasTree ? "ok" : "EMPTY"), " +
    "screenshot: \(images.count) image(s) (want: ≥1)")

// 6. Agent-cursor glide — shows the overlay, no real-pointer move.
// 6. エージェントカーソルを滑らかに動かす。オーバーレイだけを表示し、実際のポインターは動かさない。
log("watch the agent cursor glide now (no real-pointer move)…")
let cursor1 = call("move_cursor", ["x": 200, "y": 200])
Thread.sleep(forTimeInterval: 2)
let cursor2 = call("move_cursor", ["x": 900, "y": 500])
Thread.sleep(forTimeInterval: 2)
let cursorOk = (cursor1["isError"] as? Bool) != true &&
    (cursor2["isError"] as? Bool) != true
log("move_cursor — \(cursorOk ? "ok" : "FAILED")")

// 【補足】合否判定: 権限の帰属がホスト・スクリーンショットあり・AX ツリーあり・カーソル移動成功の全条件を満たせば PASS（終了コード 0）。
let pass = attribution == "host" && !images.isEmpty && hasTree && cursorOk
log(pass ? "DEMO COMPLETE: PASS" : "DEMO COMPLETE: FAIL")
driver.terminate()
daemon.terminate()
exit(pass ? 0 : 1)
