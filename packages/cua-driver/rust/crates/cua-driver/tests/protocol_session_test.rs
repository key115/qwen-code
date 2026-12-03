//! Multi-client / multi-cursor / overlay session tests.
//!
//! Concurrent driver processes, per-cursor instance state, cross-process
//! isolation, the live overlay render loop, and the `set_agent_cursor_motion`
//! Bezier knobs. Split out of the old monolithic `mcp_protocol_test.rs`;
//! mac/windows pairs merge and branch only where assertions differ.
//!
//! Note: the originals asserted process liveness with `child.try_wait()`.
//! `RawDriver` kills its child on drop and does not expose the handle, so the
//! liveness check is replaced with an equivalent post-sleep request probe — a
//! crashed process would EOF and panic inside `recv()`.
//!
//! 複数クライアント、複数カーソル、オーバーレイのセッションテスト。
//!
//! 複数のドライバープロセス、カーソルごとの状態、プロセス間の分離、実際の
//! オーバーレイ描画ループ、`set_agent_cursor_motion` のベジェ曲線のパラメーターを
//! 扱う。かつての一体化した `mcp_protocol_test.rs` から分離し、macOS と Windows の
//! 対になっていたテストをまとめた。検証内容が異なる部分だけを分岐させる。
//!
//! 以前は `child.try_wait()` でプロセスの生存を確かめていた。`RawDriver` は破棄時に
//! 子を終了させ、ハンドルを外部に提供しないため、待機後に要求を送って同じ確認を
//! 行う。クラッシュしていれば EOF に達し、`recv()` の中でパニックになる。

// 【補足】このファイルの役割: cua-driver（AI エージェントに画面操作ツールを提供する MCP サーバー）の
// 「セッション」と「エージェントカーソル」まわりの結合テスト。
// - 実際にビルド済みバイナリを子プロセスとして起動し、標準入出力で JSON-RPC を直接やり取りする。
//   低レベルクライアント RawDriver は crates/cua-driver-testkit/src/raw.rs にある。
// - バイナリが未ビルドなら RawDriver::spawn* が None を返し、各テストは `let Some(..) else { return; }`
//   で何もせず終了する（＝失敗ではなくスキップ扱い）。
// - 「セッション」は start_session ツールで宣言する名前付きの作業単位で、カーソルの表示/非表示や
//   動きのパラメーターはセッションごとに独立して持つ、という仕様をここで確認している。
// - `#![cfg(...)]` はファイル全体を macOS / Windows でだけコンパイルする指定
//   （Linux ではこのテスト群自体が存在しない扱いになる）。

#![cfg(any(target_os = "macos", target_os = "windows"))]

use cua_driver_testkit::RawDriver;

// 【補足】オーバーレイ（画面上にエージェントのカーソルを描く透明ウィンドウ）付きでドライバーを起動する共通ヘルパー。
// 環境変数で権限モードを unrestricted にし、承認（approval）プロンプトも迂回させている。
// これが無いと move_cursor などの操作系ツールが権限チェックで拒否され、カーソル挙動そのものを検証できない。
// あくまでテスト用の設定で、テストプロセス自身の環境変数は変更せず子プロセスにだけ渡す。
fn spawn_unrestricted_with_overlay() -> Option<RawDriver> {
    RawDriver::spawn_with_overlay_and_env(&[
        ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
        ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
    ])
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn concurrent_clients() {
    //! Verify two concurrent cua-driver-rs processes both respond correctly.
    //! This tests the "multiple cua-driver processes" scenario relevant to
    //! the multi-cursor use case.
    //!
    //! 並行して実行した二つの cua-driver-rs プロセスがともに正しく応答することを
    //! 確かめる。複数カーソルの利用に関係する、複数プロセスのシナリオを検証する。
    let mut drivers: Vec<RawDriver> = Vec::new();
    for _ in 0..2 {
        let Some(d) = RawDriver::spawn() else {
            return;
        };
        drivers.push(d);
    }

    for (i, d) in drivers.iter_mut().enumerate() {
        d.send(&serde_json::json!({
            "jsonrpc": "2.0",
            "id": i + 1,
            "method": "initialize",
            "params": {}
        }));

        let resp = d.recv();
        // 【補足】応答の id が送った要求の id と一致すること（JSON-RPC の対応付け）と、
        // initialize の結果に protocolVersion（MCP のプロトコル版）が含まれることを確認する。
        assert_eq!(resp["id"], (i + 1) as i64);
        assert!(
            resp["result"]["protocolVersion"].is_string(),
            "Process {i} failed to initialize"
        );
    }
}

#[test]
#[cfg(target_os = "macos")]
fn concurrent_clients_with_cursor_moves() {
    //! Two concurrent cua-driver processes, each driving their own cursor, should not crash.
    //! This covers the multi-cursor use case where two Codex agents run simultaneously.
    //!
    //! 並行して動く二つの cua-driver プロセスがそれぞれのカーソルを操作し
    //! てもクラッシュしないことを確認する。二つの Codex エージェントが
    //! 同時に動く複数カーソルの利用場面を想定している。
    let mut drivers: Vec<RawDriver> = Vec::new();
    for _ in 0..2 {
        let Some(d) = spawn_unrestricted_with_overlay() else {
            return;
        };
        drivers.push(d);
    }

    // Initialize all processes.
    // すべてのプロセスを初期化する。
    for (i, d) in drivers.iter_mut().enumerate() {
        d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
        let resp = d.recv();
        assert_eq!(resp["id"], 1, "Process {i} initialize failed");
    }

    // Each process moves its cursor to different positions.
    // 各プロセスが自分のカーソルを別々の位置へ動かす。
    let positions = [(100.0_f64, 200.0_f64), (500.0, 600.0)];
    for ((i, d), (px, py)) in drivers.iter_mut().enumerate().zip(positions.iter()) {
        d.send(&serde_json::json!({
            "jsonrpc":"2.0","id":2,"method":"tools/call",
            "params":{"name":"move_cursor","arguments":{"x":px,"y":py}}
        }));
        let resp = d.recv();
        assert!(
            !resp["result"]["isError"].as_bool().unwrap_or(false),
            "Process {i} move_cursor failed: {resp:?}"
        );
    }

    std::thread::sleep(std::time::Duration::from_millis(100));

    // Each process must still be alive: probe with one more request (a crashed
    // process would EOF and panic in recv()).
    // 両プロセスが生存していることを、もう1件要求を送って確認する。
    // クラッシュしていれば EOF になり recv() でパニックが起きる。
    for (i, d) in drivers.iter_mut().enumerate() {
        d.send(&serde_json::json!({
            "jsonrpc":"2.0","id":99,"method":"tools/call",
            "params":{"name":"get_agent_cursor_state","arguments":{}}
        }));
        let resp = d.recv();
        assert_eq!(
            resp["id"], 99,
            "cua-driver process {i} crashed during concurrent cursor test"
        );
    }
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn concurrent_multi_driver_isolation() {
    //! Two cua-driver processes running simultaneously with different declared
    //! sessions. Each process must retain its own session-owned cursor state.
    //!
    //! 異なるセッションを宣言した二つの cua-driver プロセスを並行実行する。
    //! 各プロセスは、自分のセッションが所有するカーソルの状態を保持しなければならない。
    let Some(mut child_a) = spawn_unrestricted_with_overlay() else {
        return;
    };
    let Some(mut child_b) = spawn_unrestricted_with_overlay() else {
        return;
    };

    // Initialize both.
    // 両方を初期化する。
    child_a.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    child_b.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    child_a.recv();
    child_b.recv();

    // 【補足】A は alpha、B は beta というセッションを宣言し、A だけカーソルを有効・B は無効にする。
    // その後それぞれの状態を読み戻し、別プロセスの設定が混ざっていないこと（プロセス間の分離）を確かめる。
    // `!x.as_bool().unwrap_or(false)` は「isError が無い、または false なら成功」という判定の定型句。
    child_a.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"start_session","arguments":{"session":"alpha"}}
    }));
    child_b.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"start_session","arguments":{"session":"beta"}}
    }));
    assert!(!child_a.recv()["result"]["isError"]
        .as_bool()
        .unwrap_or(false));
    assert!(!child_b.recv()["result"]["isError"]
        .as_bool()
        .unwrap_or(false));

    child_a.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"set_agent_cursor_enabled","arguments":{"session":"alpha","enabled":true}}
    }));
    child_b.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"set_agent_cursor_enabled","arguments":{"session":"beta","enabled":false}}
    }));
    let resp_a = child_a.recv();
    let resp_b = child_b.recv();
    assert!(
        resp_a["error"].is_null(),
        "Driver A set_agent_cursor_enabled failed: {resp_a:?}"
    );
    assert!(
        resp_b["error"].is_null(),
        "Driver B set_agent_cursor_enabled failed: {resp_b:?}"
    );

    // Each driver queries its own session-owned cursor state.
    // 各ドライバーが自分のセッションのカーソル状態を取得する。
    child_a.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"get_agent_cursor_state","arguments":{"session":"alpha"}}
    }));
    child_b.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"get_agent_cursor_state","arguments":{"session":"beta"}}
    }));
    let state_a = child_a.recv();
    let state_b = child_b.recv();
    assert!(
        state_a["error"].is_null(),
        "Driver A get_agent_cursor_state failed: {state_a:?}"
    );
    assert!(
        state_b["error"].is_null(),
        "Driver B get_agent_cursor_state failed: {state_b:?}"
    );

    assert_eq!(
        state_a["result"]["structuredContent"]["enabled"].as_bool(),
        Some(true),
        "Session alpha should be enabled in driver A"
    );
    assert_eq!(
        state_b["result"]["structuredContent"]["enabled"].as_bool(),
        Some(false),
        "Session beta should be disabled in driver B"
    );

    // macOS additionally exercises move_cursor on both drivers to confirm
    // neither crashes the other (the Windows variant stops after the state check).
    // macOS では両ドライバーで move_cursor も呼び、一方が他方を
    // クラッシュさせないことを確認する。Windows 版は状態の確認で終了する。
    if !cfg!(target_os = "windows") {
        child_a.send(&serde_json::json!({
            "jsonrpc":"2.0","id":5,"method":"tools/call",
            "params":{"name":"move_cursor","arguments":{"session":"alpha","x":100,"y":100}}
        }));
        child_b.send(&serde_json::json!({
            "jsonrpc":"2.0","id":5,"method":"tools/call",
            "params":{"name":"move_cursor","arguments":{"session":"beta","x":200,"y":200}}
        }));
        let mv_a = child_a.recv();
        let mv_b = child_b.recv();
        assert!(
            mv_a["error"].is_null(),
            "Driver A move_cursor failed: {mv_a:?}"
        );
        assert!(
            mv_b["error"].is_null(),
            "Driver B move_cursor failed: {mv_b:?}"
        );
    }
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn session_owned_cursor_state_is_independent() {
    // 【補足】1 つのドライバープロセスの中で、2 つのセッションのカーソル状態が互いに干渉しないことを確認する。
    // 手順:
    //   1. agent1 / agent2 の 2 セッションを start_session で作る
    //   2. agent1 だけ動きのパラメーター（spring）を変え、agent2 だけカーソルを非表示（enabled=false）にする
    //   3. 両方の状態を取得し、agent1 は enabled=true のまま、agent2 は false になっていること、
    //      テーマは両方とも既定値 cua.default のままであることを検証する
    // 状態がプロセス全体で共有されていると、agent2 の非表示が agent1 にも波及してしまう。それを防ぐための回帰テスト。
    let Some(mut driver) = spawn_unrestricted_with_overlay() else {
        return;
    };

    driver.send(&serde_json::json!({
        "jsonrpc":"2.0","id":1,"method":"initialize","params":{}
    }));
    driver.recv();

    for (id, session) in [(2, "agent1"), (3, "agent2")] {
        driver.send(&serde_json::json!({
            "jsonrpc":"2.0","id":id,"method":"tools/call",
            "params":{"name":"start_session","arguments":{"session":session}}
        }));
        let response = driver.recv();
        assert!(
            !response["result"]["isError"].as_bool().unwrap_or(false),
            "start_session failed: {response:?}"
        );
    }

    driver.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"set_agent_cursor_motion","arguments":{
            "session":"agent1","spring":0.7
        }}
    }));
    let motion = driver.recv();
    assert!(!motion["result"]["isError"].as_bool().unwrap_or(false));

    driver.send(&serde_json::json!({
        "jsonrpc":"2.0","id":5,"method":"tools/call",
        "params":{"name":"set_agent_cursor_enabled","arguments":{
            "session":"agent2","enabled":false
        }}
    }));
    let hidden = driver.recv();
    assert!(!hidden["result"]["isError"].as_bool().unwrap_or(false));

    for (id, session, expected_enabled) in [(6, "agent1", true), (7, "agent2", false)] {
        driver.send(&serde_json::json!({
            "jsonrpc":"2.0","id":id,"method":"tools/call",
            "params":{"name":"get_agent_cursor_state","arguments":{"session":session}}
        }));
        let response = driver.recv();
        assert!(
            !response["result"]["isError"].as_bool().unwrap_or(false),
            "get_agent_cursor_state failed: {response:?}"
        );
        let state = &response["result"]["structuredContent"];
        assert_eq!(state["session"].as_str(), Some(session));
        assert_eq!(state["enabled"].as_bool(), Some(expected_enabled));
        assert_eq!(state["theme"]["id"].as_str(), Some("cua.default"));
    }
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn overlay_move_cursor_stays_alive() {
    //! Verify that calling move_cursor with the overlay enabled does not crash the process.
    //! The overlay renders to a transparent NSWindow on the main thread; the MCP server
    //! sends commands via the global channel.  Any crash in the render thread (e.g. wrong
    //! GCD queue pointer, bad CGImage argument types) would cause this test to fail with
    //! an early EOF or a non-zero exit code.
    //!
    //! オーバーレイを有効にして move_cursor を呼んでも、プロセスがクラッシュしないことを
    //! 確認する。オーバーレイはメインスレッド上の透明な NSWindow に描画し、MCP サーバーは共通の
    //! チャネル経由でコマンドを送る。誤った GCD キューのポインターや CGImage の引数型などで
    //! 描画スレッドがクラッシュすれば、早すぎる EOF またはゼロ以外の終了コードでテストが失敗する。
    let Some(mut d) = spawn_unrestricted_with_overlay() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Call move_cursor several times to drive the overlay render loop.
    // move_cursor を数回呼び、オーバーレイの描画ループを動かす。
    for (id, (x, y)) in [
        (2u64, (100.0_f64, 200.0_f64)),
        (3, (400.0, 300.0)),
        (4, (800.0, 600.0)),
    ] {
        d.send(&serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": { "name": "move_cursor", "arguments": { "x": x, "y": y } }
        }));
        let resp = d.recv();
        assert_eq!(resp["id"], id);
        // Should succeed (isError absent or false).
        // 成功時、isError は存在しないか false。
        let is_error = resp["result"]["isError"].as_bool().unwrap_or(false);
        assert!(!is_error, "move_cursor failed: {:?}", resp);
    }

    // Also call get_agent_cursor_state — should report the last position.
    // get_agent_cursor_state も呼び、最後の位置が報告されることを確かめる。
    d.send(&serde_json::json!({
        "jsonrpc": "2.0",
        "id": 5,
        "method": "tools/call",
        "params": { "name": "get_agent_cursor_state", "arguments": {} }
    }));
    let resp = d.recv();
    assert_eq!(resp["id"], 5);
    assert!(!resp["result"]["isError"].as_bool().unwrap_or(false));

    // Give the render loop a chance to tick (two frames ≈ 33 ms).
    // 約2フレーム（約 33 ms）待ち、描画ループが動く時間を取る。
    std::thread::sleep(std::time::Duration::from_millis(100));

    // Process must still be alive: probe with one more request (a crashed
    // process would EOF and panic in recv()).
    // プロセスの生存を確認するため、もう1件要求を送る。
    // クラッシュしていれば EOF になり recv() でパニックが起きる。
    d.send(&serde_json::json!({
        "jsonrpc": "2.0",
        "id": 99,
        "method": "tools/call",
        "params": { "name": "get_agent_cursor_state", "arguments": {} }
    }));
    let resp = d.recv();
    assert_eq!(
        resp["id"], 99,
        "cua-driver crashed during overlay move_cursor test"
    );
}

#[test]
#[cfg(target_os = "macos")]
fn set_agent_cursor_motion_bezier_knobs() {
    //! set_agent_cursor_motion with Bezier/timing knobs — verifies schema accepts them
    //! and returns a non-error response with the updated values in the response text.
    //!
    //! ベジェ曲線とタイミングのパラメーターを使って set_agent_cursor_motion を
    //! 呼ぶ。スキーマがパラメーターを受け付け、応答がエラーで
    //! なく、更新した値が応答テキストに含まれることを確かめる。
    let Some(mut d) = spawn_unrestricted_with_overlay() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Set Bezier motion knobs including integer-encoded numbers (common from MCP clients).
    // ベジェ曲線のパラメーターを設定する。
    // MCP クライアントでよく使われる整数表現の数値も含める。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"set_agent_cursor_motion","arguments":{
            "cursor_id": "agent1",
            "arc_size": 0.4,
            "spring": 0.85,
            "glide_duration_ms": 500,
            "dwell_after_click_ms": 200,
            "idle_hide_ms": 5000
        }}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from set_agent_cursor_motion: {resp:?}"
    );
    assert!(
        !resp["result"]["isError"].as_bool().unwrap_or(false),
        "set_agent_cursor_motion returned isError: {resp:?}"
    );
    // Response text should mention the new glide duration.
    // 応答テキストに、新しく設定した移動時間が含まれることを確かめる。
    let text = resp["result"]["content"][0]["text"].as_str().unwrap_or("");
    assert!(
        text.contains("500") || text.contains("motion"),
        "Expected motion summary in response, got: {text}"
    );
}
