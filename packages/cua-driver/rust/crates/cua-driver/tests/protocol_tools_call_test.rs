//! Per-tool `tools/call` integration tests.
//!
//! Drives the real tools end-to-end over JSON-RPC: list_apps, get_config /
//! check_permissions, the accessibility tree, list_windows, screen size /
//! cursor position, window-state AX mode, scroll, type_text, hotkey,
//! press_key, click / double_click / right_click, and set_value. Split out
//! of the old monolithic `mcp_protocol_test.rs`; mac/windows pairs merge into
//! one fn and branch only where the platforms differ (list_apps `apps` vs
//! `processes`, get_config platform string, check_permissions keys, type_text
//! target app, hotkey modifier, etc.).
//!
//! 個々のツールについて `tools/call` の統合テストを行う。
//!
//! JSON-RPC で実際のツールを呼ぶ。アプリ一覧、設定と権限の確認、アクセシビリティーツリー、
//! ウィンドウ一覧、画面サイズとカーソル位置、AX モードでのウィンドウ状態、スクロール、
//! テキスト入力、ショートカットや単一キー、クリック・ダブルクリック・右クリック、
//! set_value を通して検証する。かつての一体化した `mcp_protocol_test.rs` から分離し、
//! macOS と Windows の対になったテストを一つの関数にまとめた。list_apps の `apps`
//! と `processes`、get_config のプラットフォーム名、check_permissions のキー、
//! type_text の対象アプリ、hotkey の修飾キーなど、OS による差がある場所だけ分岐する。

// 【補足】このファイルの役割: cua-driver が MCP の `tools/call` で公開する各ツールを、
// 実バイナリに対して 1 つずつ呼び出して応答の形と副作用を確かめる結合テスト。
// - RawDriver（crates/cua-driver-testkit/src/raw.rs）は initialize から自分で送る低レベルクライアント。
//   Windows 専用テストで使う McpDriver（同 mcp.rs）は initialize を自動で済ませ、`call()` で
//   ツールを呼べる高レベルクライアント。
// - 応答は MCP の CallToolResult 形式で、`result.content`（人間/LLM 向けのテキスト配列）と
//   `result.structuredContent`（プログラム向けの JSON）、失敗時の `result.isError` を持つ。
//   プロトコル自体の失敗は `error` フィールドに入るので、両方を区別して検査している。
// - バイナリ未ビルド時は spawn が None を返し、テストは何もせず終わる（スキップ扱い）。
// - `cfg!(...)` は実行時に分岐する式（両 OS の分岐がともにコンパイルされる）、`#[cfg(...)]` は
//   コンパイル時にその項目自体を除外する属性、という違いがある。

#![cfg(any(target_os = "macos", target_os = "windows"))]

use cua_driver_testkit::RawDriver;
#[cfg(target_os = "windows")]
use cua_driver_testkit::{Driver, McpDriver};

// 【補足】権限モードを unrestricted にし、承認（approval）を迂回してドライバーを起動する。
// クリックや入力などの操作系ツールは既定の権限モードだと拒否・承認待ちになるため、
// ツール本体の動作を検証するテストではこの設定が必要になる。
fn spawn_unrestricted() -> Option<RawDriver> {
    RawDriver::spawn_with_env(&[
        ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
        ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
    ])
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn tools_call_list_apps() {
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    // Initialize.
    // 初期化する。
    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Call list_apps.
    // list_apps を呼ぶ。
    d.send(&serde_json::json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": { "name": "list_apps", "arguments": {} }
    }));
    // 【補足】list_apps はインストール済みアプリの探索も行うが、それは時間予算内で打ち切る設計。
    // 8 秒を超えたら、探索が予算を守らず MCP 応答を遅らせている（エージェントが待たされる）と判断する。
    let started = std::time::Instant::now();
    let resp = d.recv();
    assert!(
        started.elapsed() < std::time::Duration::from_secs(8),
        "list_apps exceeded its optional installed-app discovery budget: {:?}",
        started.elapsed()
    );
    assert_eq!(resp["id"], 2);
    assert!(resp["result"]["content"].is_array());
    if cfg!(target_os = "windows") {
        let text = resp["result"]["content"][0]["text"].as_str().unwrap();
        assert!(
            text.contains("Found"),
            "Expected process list text, got: {}",
            text
        );
        // Windows backend returns "processes" key.
        // Windows バックエンドは「processes」キーを返す。
        assert!(
            resp["result"]["structuredContent"]["processes"].is_array(),
            "Expected processes array: {:?}",
            resp["result"]["structuredContent"]
        );
    } else {
        let content = &resp["result"]["content"][0];
        assert_eq!(content["type"], "text");
        let text = content["text"].as_str().unwrap();
        // Should contain some running apps.
        // 実行中のアプリがいくつか含まれるはず。
        assert!(
            text.contains("Found"),
            "Expected app list text, got: {}",
            text
        );
    }
}

#[test]
#[cfg(target_os = "windows")]
fn launch_unknown_app_is_bounded_and_keeps_mcp_session_responsive() {
    // 【補足】存在しないアプリ名で launch_app を呼んだときの回帰テスト（名前の Issue2856 は関連 Issue 番号）。
    // 検証内容:
    //   1. 10 秒以内に「見つからない」等の明示的なエラーで返ること（探索が無限に続かない）
    //   2. その直後の list_windows が 5 秒以内に正常応答すること（失敗した起動がセッションを固まらせない）
    // アプリ名にプロセス ID を含めているのは、偶然実在する名前と衝突しないようにするため。
    let Some(mut driver) = McpDriver::spawn_with_env(&[
        ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
        ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
    ]) else {
        return;
    };
    let missing_name = format!("CuaMissingAppIssue2856_{}.exe", std::process::id());

    let launch_started = std::time::Instant::now();
    let launch = driver.call("launch_app", serde_json::json!({ "name": missing_name }));
    let launch_elapsed = launch_started.elapsed();
    assert!(
        launch_elapsed < std::time::Duration::from_secs(10),
        "unknown-app launch exceeded its hard response budget: {launch_elapsed:?}; response={:?}",
        launch.raw
    );
    assert!(
        launch.is_error(),
        "unknown app should fail: {:?}",
        launch.raw
    );
    let error = launch.text().to_ascii_lowercase();
    assert!(
        error.contains("not found") || error.contains("lookup") && error.contains("unavailable"),
        "expected an explicit not-found or lookup-unavailable error, got: {}",
        launch.text()
    );

    let follow_up_started = std::time::Instant::now();
    let windows = driver.call("list_windows", serde_json::json!({}));
    let follow_up_elapsed = follow_up_started.elapsed();
    assert!(
        follow_up_elapsed < std::time::Duration::from_secs(5),
        "follow-up list_windows call was not responsive: {follow_up_elapsed:?}; response={:?}",
        windows.raw
    );
    assert!(
        !windows.is_error(),
        "follow-up list_windows failed after unknown launch: {:?}",
        windows.raw
    );
    assert!(
        windows.structured()["windows"].is_array(),
        "follow-up list_windows returned no windows array: {:?}",
        windows.raw
    );
}

#[test]
#[cfg(target_os = "windows")]
#[ignore = "requires an interactive Windows desktop with Microsoft Edge installed"]
fn launch_edge_from_apps_folder_registration() {
    // 【補足】Edge のような AppsFolder（スタートメニュー登録）経由のアプリを名前で起動できるかを確かめる。
    // 実デスクトップと Edge が必要なので `#[ignore]` で通常は実行されず、`cargo test -- --ignored` で手動実行する。
    let Some(mut driver) = McpDriver::spawn_with_env(&[
        ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
        ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
    ]) else {
        return;
    };

    let launch = driver.call(
        "launch_app",
        serde_json::json!({
            "name": "Microsoft Edge",
            "urls": ["https://example.com"]
        }),
    );
    assert!(
        !launch.is_error(),
        "Edge AppsFolder launch failed: {:?}",
        launch.raw
    );
    assert!(
        launch.structured()["pid"]
            .as_u64()
            .is_some_and(|pid| pid > 0),
        "Edge AppsFolder launch returned no process id: {:?}",
        launch.raw
    );
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn get_config_and_check_permissions() {
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"get_config","arguments":{}}
    }));
    let resp = d.recv();
    // 【補足】get_config の platform が実行中の OS 名と一致することを確認する。
    assert!(!resp["result"]["isError"].as_bool().unwrap_or(false));
    if cfg!(target_os = "windows") {
        assert_eq!(resp["result"]["structuredContent"]["platform"], "windows");
    } else {
        assert_eq!(resp["result"]["structuredContent"]["platform"], "macos");
    }

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"check_permissions","arguments":{"prompt":false}}
    }));
    let resp = d.recv();
    assert!(!resp["result"]["isError"].as_bool().unwrap_or(false));
    if cfg!(target_os = "windows") {
        let sc = &resp["result"]["structuredContent"];
        // Windows returns elevated, uia, post_message booleans.
        // Windows は elevated、uia、post_message の各値を真偽値で返す。
        assert!(
            sc["uia"].as_bool().unwrap_or(false),
            "uia should be true: {sc:?}"
        );
        assert!(
            sc["post_message"].as_bool().unwrap_or(false),
            "post_message should be true: {sc:?}"
        );
        assert!(
            sc["elevated"].is_boolean(),
            "elevated should be a boolean: {sc:?}"
        );
    } else {
        // Returns structured content with accessibility and screen_recording booleans.
        // accessibility と screen_recording の真偽値を含む構造化コンテンツを返す。
        assert!(resp["result"]["structuredContent"]["accessibility"].is_boolean());
    }

    // set_config — change max_image_dimension and verify get_config reflects it.
    // capture_mode / capture_scope are no longer persistent settings on macOS
    // (capture_scope is per-session); max_image_dimension is the
    // cross-platform persisted field this exercises.
    // set_config で max_image_dimension を変え、その結果が get_config に反映されることを
    // 確認する。macOS では capture_mode と capture_scope は永続設定から外れ、capture_scope は
    // セッション単位になった。ここでは OS 共通の永続化フィールド max_image_dimension を使う。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"set_config","arguments":{"max_image_dimension": 1920}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from set_config: {resp:?}"
    );
    if !cfg!(target_os = "windows") {
        let content = resp["result"]["content"].as_array().expect("content array");
        assert!(!content.is_empty(), "set_config returned empty content");
    }

    // get_config should now reflect the updated value.
    // get_config が更新後の値を返すはず。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":5,"method":"tools/call",
        "params":{"name":"get_config","arguments":{}}
    }));
    let resp = d.recv();
    assert_eq!(
        resp["result"]["structuredContent"]["max_image_dimension"], 1920,
        "get_config should reflect max_image_dimension change"
    );
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn get_accessibility_tree() {
    //! get_accessibility_tree returns a lightweight process+window snapshot.
    //!
    //! get_accessibility_tree はプロセスとウィンドウの軽量なスナップショットを返す。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"get_accessibility_tree","arguments":{}}
    }));
    let resp = d.recv();
    assert!(resp["error"].is_null(), "Protocol error: {resp:?}");
    assert!(
        !resp["result"]["isError"].as_bool().unwrap_or(false),
        "get_accessibility_tree returned error: {resp:?}"
    );

    let sc = &resp["result"]["structuredContent"];
    if cfg!(target_os = "windows") {
        // Windows backend returns both "processes" and "windows" keys.
        // Windows バックエンドは「processes」と「windows」の両方のキーを返す。
        assert!(
            sc["processes"].is_array(),
            "Expected processes array: {sc:?}"
        );
        assert!(sc["windows"].is_array(), "Expected windows array: {sc:?}");
    } else {
        // macOS backend returns "apps"; Linux returns "processes". Either key is valid.
        // macOS は「apps」、Linux は「processes」を返す。どちらのキーも有効。
        let has_apps = sc["apps"].is_array() || sc["processes"].is_array();
        assert!(
            has_apps,
            "Expected apps or processes array in structured content, got: {sc:?}"
        );
    }

    let content = resp["result"]["content"].as_array().expect("content array");
    assert!(!content.is_empty(), "Expected non-empty content");
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn list_windows_structured_content() {
    //! Verify list_windows returns structuredContent.windows array with expected fields.
    //!
    //! list_windows が structuredContent.windows に
    //! 想定するフィールドを持つ配列を返すことを確認する。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{}}
    }));
    let resp = d.recv();
    assert!(resp["error"].is_null(), "Protocol error: {resp:?}");
    assert!(
        !resp["result"]["isError"].as_bool().unwrap_or(false),
        "list_windows returned error: {resp:?}"
    );

    let sc = &resp["result"]["structuredContent"];
    assert!(
        sc["windows"].is_array(),
        "Expected windows array in structuredContent: {sc:?}"
    );

    // If there are any windows, verify the expected fields are present.
    // ウィンドウがあれば、想定するフィールドがあることを確認する。
    if let Some(wins) = sc["windows"].as_array() {
        if let Some(w) = wins.first() {
            assert!(
                w["window_id"].is_number(),
                "window_id missing from window: {w:?}"
            );
            assert!(w["pid"].is_number(), "pid missing from window: {w:?}");
        }
    }
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn get_screen_size_and_cursor_position() {
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // get_screen_size
    // 画面サイズを取得し、幅・高さが正の値であることを確認する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"get_screen_size","arguments":{}}
    }));
    let resp = d.recv();
    assert!(
        !resp["result"]["isError"].as_bool().unwrap_or(false),
        "get_screen_size failed: {resp:?}"
    );
    let sc = &resp["result"]["structuredContent"];
    assert!(
        sc["width"].as_f64().unwrap_or(0.0) > 0.0,
        "width should be positive"
    );
    assert!(
        sc["height"].as_f64().unwrap_or(0.0) > 0.0,
        "height should be positive"
    );

    // get_cursor_position
    // 現在のマウスカーソル位置を取得する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"get_cursor_position","arguments":{}}
    }));
    let resp = d.recv();
    assert!(
        !resp["result"]["isError"].as_bool().unwrap_or(false),
        "get_cursor_position failed: {resp:?}"
    );
    // x and y may be 0,0 or any value — just verify the keys exist and are numbers.
    // x と y は (0,0) でもそれ以外でもよい。
    // それぞれキーが存在して値が数値であることを確認する。
    assert!(
        resp["result"]["structuredContent"]["x"].is_number(),
        "x should be a number"
    );
    assert!(
        resp["result"]["structuredContent"]["y"].is_number(),
        "y should be a number"
    );
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn get_window_state_returns_both_with_opt_out() {
    //! Perception is mode-agnostic: get_window_state returns BOTH the tree AND a
    //! screenshot by default (the deprecated `capture_mode` arg is ignored), and
    //! `include_screenshot:false` is the opt-out that returns the tree only.
    //!
    //! 観測結果はモードに依存しない。既定の get_window_state はツリーと
    //! スクリーンショットの両方を返し、非推奨の `capture_mode` 引数は
    //! 無視する。`include_screenshot:false` を指定するとツリーだけを返す。
    // 【補足】get_window_state はエージェントが「いま画面がどうなっているか」を知るための主要ツール。
    // AX（アクセシビリティ）ツリー＝ UI 要素の階層構造と、スクリーンショット画像の両方を返す。
    // 手順: list_windows で pid と window_id を持つウィンドウを 1 つ選び、
    //   (1) 既定呼び出し (2) include_screenshot:false (3) 非推奨 capture_mode:"vision" の 3 通りで応答を比べる。
    // 対象ウィンドウが 1 つも無い環境（ヘッドレス CI など）ではスキップする。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{}}
    }));
    let resp = d.recv();
    let windows = resp["result"]["structuredContent"]["windows"].as_array();
    let first_win = windows.and_then(|a| {
        a.iter()
            .find(|w| w["pid"].as_i64().is_some() && w["window_id"].as_u64().is_some())
    });

    let Some(win) = first_win else {
        eprintln!("No windows found — skipping get_window_state perception test");
        return;
    };
    let pid = win["pid"].as_i64().unwrap();
    let wid = win["window_id"].as_u64().unwrap();

    // DEFAULT (no capture_mode): both tree AND a screenshot come back.
    // 既定では capture_mode を省き、ツリーとスクリーンショットの両方が返る。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"get_window_state","arguments":{
            "pid": pid, "window_id": wid
        }}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from get_window_state: {resp:?}"
    );

    let content = resp["result"]["content"].as_array().expect("content array");
    assert!(!content.is_empty(), "Expected at least one content item");
    let sc = &resp["result"]["structuredContent"];
    assert_eq!(
        sc["window_id"].as_u64().unwrap_or(0),
        wid,
        "structuredContent.window_id mismatch"
    );
    assert_eq!(
        sc["pid"].as_i64().unwrap_or(0),
        pid,
        "structuredContent.pid mismatch"
    );
    assert!(
        sc["element_count"].is_number(),
        "expected element_count in structuredContent: {sc:?}"
    );
    // The screenshot is delivered by default (skip the strict image assertion on
    // Windows, whose capture can vary, and when screen-recording isn't granted).
    // 既定ではスクリーンショットも届く。キャプチャー結果が一定しないことが
    // ある Windows や、画面収録が許可されていない場合は、画像に関する厳密な検証を省く。
    if !cfg!(target_os = "windows") && !sc["screenshot_width"].is_null() {
        let has_image = content.iter().any(|c| c["type"] == "image");
        assert!(
            has_image,
            "default get_window_state should deliver a screenshot image: {content:?}"
        );
        assert!(
            sc["screenshot_width"].as_f64().unwrap_or(0.0) > 0.0,
            "default mode should report screenshot_width: {sc:?}"
        );
    }

    // OPT-OUT: include_screenshot:false → tree only, NO image / no screenshot_width.
    // 省略指定の include_screenshot:false では、ツリーだけ
    // を返し、画像も screenshot_width も含めない。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"get_window_state","arguments":{
            "pid": pid, "window_id": wid, "include_screenshot": false
        }}
    }));
    let tree_only = d.recv();
    assert!(
        tree_only["error"].is_null(),
        "Protocol error from tree-only get_window_state: {tree_only:?}"
    );
    let to_content = tree_only["result"]["content"]
        .as_array()
        .expect("content array");
    let to_has_image = to_content.iter().any(|c| c["type"] == "image");
    assert!(
        !to_has_image,
        "include_screenshot:false must NOT return an image, got: {to_content:?}"
    );
    assert!(
        tree_only["result"]["structuredContent"]["screenshot_width"].is_null(),
        "include_screenshot:false must not report screenshot_width: {tree_only:?}"
    );

    // DEPRECATED `capture_mode:"vision"` must be IGNORED — still returns the tree.
    // 非推奨の `capture_mode:"vision"` は無視され、ツリーを引き続き返す必要がある。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":5,"method":"tools/call",
        "params":{"name":"get_window_state","arguments":{
            "pid": pid, "window_id": wid, "capture_mode": "vision"
        }}
    }));
    let dep = d.recv();
    assert!(
        dep["error"].is_null(),
        "Protocol error: deprecated capture_mode must be accepted, not rejected: {dep:?}"
    );
    assert!(
        dep["result"]["structuredContent"]["element_count"].is_number(),
        "capture_mode=vision is ignored — the tree must still be present: {dep:?}"
    );
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn scroll_tool() {
    //! scroll with direction=down, by=line, amount=1 against the first available window.
    //! Verifies the tool is accepted and returns content, not a protocol error.
    //!
    //! 最初に利用可能なウィンドウに direction=down、by=line、amount=1 で scroll を実行する。
    //! ツールが呼び出しを受け付け、プロトコルエラーにならずコンテンツが返ることを確認する。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Find a pid with a window.
    // ウィンドウを持つ PID を探す。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_apps","arguments":{}}
    }));
    let resp = d.recv();
    let pid = if cfg!(target_os = "windows") {
        // Windows list_apps returns "processes".
        // Windows の list_apps は「processes」を返す。
        let procs = resp["result"]["structuredContent"]["processes"].as_array();
        let Some(proc_) = procs.and_then(|a| a.iter().find(|p| p["pid"].as_i64().is_some())) else {
            eprintln!("No processes found — skipping scroll test");
            return;
        };
        proc_["pid"].as_i64().unwrap()
    } else {
        let apps = resp["result"]["structuredContent"]["apps"].as_array();
        let Some(app) = apps.and_then(|a| a.iter().find(|a| a["pid"].as_i64().is_some())) else {
            eprintln!("No apps found — skipping scroll test");
            return;
        };
        app["pid"].as_i64().unwrap()
    };

    // scroll with minimal parameters — window_id is auto-resolved from pid.
    // 最小限の引数で scroll を呼ぶ。window_id は pid から自動的に特定される。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"scroll","arguments":{"pid": pid, "direction": "down", "amount": 1}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from scroll: {resp:?}"
    );
    let content = resp["result"]["content"].as_array().expect("content array");
    assert!(!content.is_empty(), "scroll returned empty content");
}

#[test]
#[cfg(target_os = "macos")]
fn type_text_tool() {
    //! Opens TextEdit (or reuses it if already running) and types a short string via type_text.
    //! Skips gracefully if TextEdit is not available or has no window.
    //!
    //! TextEdit を開き（すでに実行中なら再利用）、type_text で短い文字列を
    //! 入力する。TextEdit が利用できない場合やウィンドウがない場合はスキップする。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Launch TextEdit (no-op if already running).
    // TextEdit を起動する。すでに起動していれば何もしない。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"launch_app","arguments":{"name":"TextEdit"}}
    }));
    d.recv();
    std::thread::sleep(std::time::Duration::from_millis(800));

    // Find TextEdit's pid.
    // TextEdit の PID を調べる。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"list_apps","arguments":{}}
    }));
    let resp = d.recv();
    let apps = resp["result"]["structuredContent"]["apps"].as_array();
    let Some(app) = apps.and_then(|a| {
        a.iter().find(|a| {
            a["name"]
                .as_str()
                .map(|n| n.eq_ignore_ascii_case("textedit"))
                .unwrap_or(false)
        })
    }) else {
        eprintln!("TextEdit not found — skipping type_text test");
        return;
    };
    let pid = app["pid"].as_i64().unwrap();

    // Find TextEdit's first on-screen window.
    // TextEdit の画面上の最初のウィンドウを探す。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{"pid": pid, "on_screen_only": true}}
    }));
    let resp = d.recv();
    let wins = resp["result"]["structuredContent"]["windows"].as_array();
    let Some(win) = wins.and_then(|a| a.first()) else {
        eprintln!("TextEdit has no on-screen windows — skipping type_text test");
        return;
    };
    let wid = win["window_id"].as_u64().unwrap();

    // type_text into TextEdit's window.
    // TextEdit のウィンドウに type_text で入力する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":5,"method":"tools/call",
        "params":{"name":"type_text","arguments":{"pid": pid, "window_id": wid, "text": "cua-test"}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from type_text: {resp:?}"
    );
    let content = resp["result"]["content"].as_array().expect("content array");
    assert!(!content.is_empty(), "type_text returned empty content");
}

#[test]
#[cfg(target_os = "windows")]
fn type_text_notepad() {
    //! Launch Notepad, type a short string via type_text. Skips if Notepad unavailable.
    //!
    //! メモ帳を起動し、type_text で短い文字列を入力する。利用できない場合はスキップする。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Launch Notepad.
    // メモ帳を起動する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"launch_app","arguments":{"name":"notepad.exe"}}
    }));
    d.recv();
    std::thread::sleep(std::time::Duration::from_millis(1000));

    // Find Notepad in running processes.
    // 実行中のプロセスからメモ帳を探す。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"list_apps","arguments":{}}
    }));
    let resp = d.recv();
    let procs = resp["result"]["structuredContent"]["processes"].as_array();
    let Some(proc_) = procs.and_then(|a| {
        a.iter().find(|p| {
            p["name"]
                .as_str()
                .map(|n| n.to_lowercase().contains("notepad"))
                .unwrap_or(false)
        })
    }) else {
        eprintln!("Notepad not found — skipping type_text test");
        return;
    };
    let pid = proc_["pid"].as_i64().unwrap();

    // Find Notepad's window.
    // メモ帳のウィンドウを探す。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{"pid":pid,"on_screen_only":true}}
    }));
    let resp = d.recv();
    let wins = resp["result"]["structuredContent"]["windows"].as_array();
    let Some(win) = wins.and_then(|a| a.first()) else {
        eprintln!("Notepad has no on-screen windows — skipping type_text test");
        return;
    };
    let wid = win["window_id"].as_u64().unwrap();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":5,"method":"tools/call",
        "params":{"name":"type_text","arguments":{"pid":pid,"window_id":wid,"text":"cua-test"}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from type_text: {resp:?}"
    );
    assert!(!resp["result"]["content"]
        .as_array()
        .map(|a| a.is_empty())
        .unwrap_or(true));
}

#[test]
#[cfg(target_os = "macos")]
fn type_text_chars_tool() {
    //! Verify type_text_chars with delay_ms is accepted without error (dry-run via TextEdit or
    //! a pid that accepts WM_CHAR). We just verify the tool responds with a non-error.
    //! Skips gracefully if no visible TextEdit window.
    //!
    //! delay_ms を伴う type_text_chars がエラーなく受け付けられることを確かめる。
    //! TextEdit または WM_CHAR を受け付ける PID で試し、ツールがエラーを返さないこと
    //! だけを確認する。表示中の TextEdit ウィンドウがない場合はスキップする。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // list_apps to find a target (e.g. TextEdit).
    // list_apps で TextEdit などの対象を特定する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_apps","arguments":{}}
    }));
    let resp = d.recv();
    let apps = resp["result"]["structuredContent"]["apps"].as_array();
    let textedit_pid = apps.and_then(|arr| {
        arr.iter()
            .find(|a| a["name"].as_str().unwrap_or("").contains("TextEdit"))
            .and_then(|a| a["pid"].as_i64())
    });

    let Some(pid) = textedit_pid else {
        eprintln!("TextEdit not running — skipping type_text_chars test");
        return;
    };

    // Resolve an exact on-screen window. PID-only targeting is deliberately
    // refused when an app owns multiple eligible windows.
    // 対象となる画面上のウィンドウを一つに特定する。候補となるウィンドウを
    // 同じアプリが複数持つときは、PID だけの指定を意図的に拒否する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{"pid":pid,"on_screen_only":true}}
    }));
    let resp = d.recv();
    let windows = resp["result"]["structuredContent"]["windows"].as_array();
    let Some(window_id) = windows
        .and_then(|windows| windows.first())
        .and_then(|window| window["window_id"].as_u64())
    else {
        eprintln!("TextEdit has no on-screen windows — skipping type_text_chars test");
        return;
    };

    // type_text_chars with delay_ms=5 — just verify the tool invocation is accepted.
    // delay_ms=5 で type_text_chars を呼ぶ。ツールが呼び出しを受け付けることだけを確かめる。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"type_text_chars","arguments":{
            "pid": pid, "window_id": window_id, "text": "hi", "delay_ms": 5
        }}
    }));
    let resp = d.recv();
    if resp["result"]["isError"].as_bool().unwrap_or(false)
        && matches!(
            resp["result"]["structuredContent"]["code"].as_str(),
            Some("off_space_or_ax_unresolved" | "window_target_not_found")
        )
    {
        eprintln!(
            "TextEdit has no safe AX-resolved input target in this desktop session — skipping type_text_chars test"
        );
        return;
    }
    assert!(
        !resp["result"]["isError"].as_bool().unwrap_or(false),
        "type_text_chars returned error: {resp:?}"
    );
    let msg = resp["result"]["content"][0]["text"].as_str().unwrap_or("");
    // type_text reports "Inserted" when an AX read-back verified the text, and
    // "Sent (unverified)" when it dispatched but couldn't confirm (e.g. the field
    // wasn't focused/frontmost) — both are accepted invocations. "Typed" covers
    // the standalone type_text_chars wording.
    // AX から読み返してテキストを確認できた場合に type_text は「Inserted」を
    // 返す。送信したもののフォーカスや最前面の状態などで確認できなければ
    // 「Sent (unverified)」を返す。どちらの場合も呼び出し自体は受け付けられている。
    // 単独の type_text_chars では「Typed」という文言も対象になる。
    assert!(
        msg.contains("Typed") || msg.contains("Inserted") || msg.contains("Sent"),
        "Unexpected message: {msg}"
    );
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn hotkey_keys_array() {
    //! Verify hotkey accepts a keys array without a protocol error.
    //!
    //! hotkey が keys 配列をプロトコルエラーなしに受け付けることを確認する。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{}}
    }));
    let resp = d.recv();
    let windows = resp["result"]["structuredContent"]["windows"].as_array();
    let first_win = windows.and_then(|a| a.iter().find(|w| w["pid"].as_i64().is_some()));

    let Some(win) = first_win else {
        eprintln!("No windows found — skipping hotkey keys array test");
        return;
    };
    let pid = win["pid"].as_i64().unwrap();
    let wid = win["window_id"].as_u64().unwrap();

    // keys array should be parsed and the tool invoked; result may succeed or fail depending
    // on whether the target app accepts the hotkey, but there must be no protocol error.
    // Windows uses ["ctrl","a"]; macOS uses ["cmd","a"].
    // keys 配列が解析され、ツールが実行されることを確かめる。対象アプリが
    // ショートカットを受け付けるかどうかで結果は成功にも失敗にもなり得るが、
    // プロトコルエラーにはならない。Windows は ["ctrl","a"]、macOS は ["cmd","a"] を使う。
    let keys = if cfg!(target_os = "windows") {
        serde_json::json!(["ctrl", "a"])
    } else {
        serde_json::json!(["cmd", "a"])
    };
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"hotkey","arguments":{
            "pid": pid, "window_id": wid, "keys": keys
        }}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from hotkey: {resp:?}"
    );
    let content = resp["result"]["content"].as_array().expect("content array");
    assert!(!content.is_empty(), "hotkey should return content");
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn press_key_harmless() {
    //! press_key with a harmless key (F24 — virtually no app responds to it) sent to the
    //! first available window. Just verifies the tool doesn't return a protocol error.
    //!
    //! 利用可能な最初のウィンドウに対し、ほぼどのアプリにも割り当てられていない
    //! F24 を press_key で送る。ツールがプロトコルエラーを返さないことだけを確認する。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Find a window to target.
    // 対象のウィンドウを探す。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{}}
    }));
    let resp = d.recv();
    let wins = resp["result"]["structuredContent"]["windows"].as_array();
    let Some(win) = wins.and_then(|a| a.iter().find(|w| w["pid"].as_i64().is_some())) else {
        eprintln!("No windows found — skipping press_key test");
        return;
    };
    let pid = win["pid"].as_i64().unwrap();
    let wid = win["window_id"].as_u64().unwrap();

    // F24 is a function key that virtually no app binds — safe to send.
    // F24 に機能を割り当てているアプリはほぼないため、安全に送ることができる。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"press_key","arguments":{"pid": pid, "window_id": wid, "key": "F24"}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from press_key: {resp:?}"
    );
    // Tool may succeed or return an app error, but must NOT be a protocol-level error.
    // 成功またはアプリ側のエラーは許容する。プロトコル層のエラーは認めない。
    let content = resp["result"]["content"].as_array().expect("content array");
    assert!(!content.is_empty(), "press_key returned empty content");
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn click_pixel_path() {
    //! click at window-local (5, 5) — title bar area, safe to click without disrupting UI.
    //! Verifies the pixel-coordinate path for click works without a protocol error.
    //!
    //! ウィンドウ内の (5, 5) はタイトルバーの領域に当たり、UI を乱さずにクリックできる。
    //! ピクセル座標による click がプロトコルエラーなしに機能することを確認する。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Find an on-screen window.
    // 画面上のウィンドウを探す。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{"on_screen_only": true}}
    }));
    let resp = d.recv();
    let wins = resp["result"]["structuredContent"]["windows"].as_array();
    let Some(win) = wins.and_then(|a| a.iter().find(|w| w["pid"].as_i64().is_some())) else {
        eprintln!("No on-screen windows — skipping click pixel path test");
        return;
    };
    let pid = win["pid"].as_i64().unwrap();
    let wid = win["window_id"].as_u64().unwrap();

    // Click at (5, 5) in window-local coords — title bar, harmless.
    // ウィンドウを基準とする座標 (5, 5) をクリックする。タイトルバー上の影響のない位置。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"click","arguments":{"pid": pid, "window_id": wid, "x": 5.0, "y": 5.0}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from click: {resp:?}"
    );
    let content = resp["result"]["content"].as_array().expect("content array");
    assert!(!content.is_empty(), "click returned empty content");
}

#[test]
#[cfg(target_os = "windows")]
fn double_click_and_right_click() {
    // 【補足】画面上のウィンドウを 1 つ選び、ウィンドウ左上付近 (5, 5)（タイトルバー付近で無害な位置）に
    // double_click と right_click を送る。プロトコルエラーが無く、content が空でないことだけを確認する
    // （実際のクリック結果は対象アプリ次第なので検証しない）。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{"on_screen_only":true}}
    }));
    let resp = d.recv();
    let wins = resp["result"]["structuredContent"]["windows"].as_array();
    let Some(win) = wins.and_then(|a| a.iter().find(|w| w["pid"].as_i64().is_some())) else {
        eprintln!("No on-screen windows — skipping double/right click test");
        return;
    };
    let pid = win["pid"].as_i64().unwrap();
    let wid = win["window_id"].as_u64().unwrap();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"double_click","arguments":{"pid":pid,"window_id":wid,"x":5.0,"y":5.0}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from double_click: {resp:?}"
    );
    assert!(!resp["result"]["content"]
        .as_array()
        .map(|a| a.is_empty())
        .unwrap_or(true));

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"right_click","arguments":{"pid":pid,"window_id":wid,"x":5.0,"y":5.0}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from right_click: {resp:?}"
    );
    assert!(!resp["result"]["content"]
        .as_array()
        .map(|a| a.is_empty())
        .unwrap_or(true));
}

#[test]
#[cfg(target_os = "macos")]
fn double_click_and_right_click_pixel_path() {
    //! double_click and right_click at title-bar coords — verifies both tools accept pixel path.
    //!
    //! タイトルバーの座標で double_click と right_click を呼び、
    //! どちらもピクセル座標指定を受け付けることを確かめる。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{"on_screen_only": true}}
    }));
    let resp = d.recv();
    let wins = resp["result"]["structuredContent"]["windows"].as_array();
    let Some(win) = wins.and_then(|a| a.iter().find(|w| w["pid"].as_i64().is_some())) else {
        eprintln!("No on-screen windows — skipping double/right click test");
        return;
    };
    let pid = win["pid"].as_i64().unwrap();
    let wid = win["window_id"].as_u64().unwrap();

    // double_click at safe coords.
    // 影響のない座標で double_click を呼ぶ。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"double_click","arguments":{"pid": pid, "window_id": wid, "x": 5.0, "y": 5.0}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from double_click: {resp:?}"
    );
    assert!(
        !resp["result"]["content"]
            .as_array()
            .map(|a| a.is_empty())
            .unwrap_or(true),
        "double_click returned empty content"
    );

    // right_click at same coords.
    // 同じ座標で right_click を呼ぶ。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"right_click","arguments":{"pid": pid, "window_id": wid, "x": 5.0, "y": 5.0}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from right_click: {resp:?}"
    );
    assert!(
        !resp["result"]["content"]
            .as_array()
            .map(|a| a.is_empty())
            .unwrap_or(true),
        "right_click returned empty content"
    );
}

#[test]
#[cfg(target_os = "macos")]
fn set_value_via_element_index() {
    //! get_window_state on TextEdit → find a text-area element → set_value on it.
    //! Skips gracefully if TextEdit is not available.
    //!
    //! TextEdit で get_window_state を呼び、テキスト領域の要素を探し、
    //! set_value を実行する。TextEdit が利用できなければスキップする。
    let Some(mut d) = spawn_unrestricted() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    // Ensure TextEdit is running.
    // TextEdit が起動していることを確認する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"launch_app","arguments":{"name":"TextEdit"}}
    }));
    d.recv();
    std::thread::sleep(std::time::Duration::from_millis(800));

    // Find TextEdit.
    // TextEdit を探す。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":3,"method":"tools/call",
        "params":{"name":"list_apps","arguments":{}}
    }));
    let resp = d.recv();
    let apps = resp["result"]["structuredContent"]["apps"].as_array();
    let Some(app) = apps.and_then(|a| {
        a.iter().find(|a| {
            a["name"]
                .as_str()
                .map(|n| n.eq_ignore_ascii_case("textedit"))
                .unwrap_or(false)
        })
    }) else {
        eprintln!("TextEdit not found — skipping set_value test");
        return;
    };
    let pid = app["pid"].as_i64().unwrap();

    // Get first window.
    // 最初のウィンドウを取得する。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":4,"method":"tools/call",
        "params":{"name":"list_windows","arguments":{"pid": pid, "on_screen_only": true}}
    }));
    let resp = d.recv();
    let wins = resp["result"]["structuredContent"]["windows"].as_array();
    let Some(win) = wins.and_then(|a| a.first()) else {
        eprintln!("TextEdit has no on-screen windows — skipping set_value test");
        return;
    };
    let wid = win["window_id"].as_u64().unwrap();

    // Walk AX tree to get element_count — we'll target element_index 0.
    // AX ツリーをたどって element_count を取得する。element_index 0 を対象にする。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":5,"method":"tools/call",
        "params":{"name":"get_window_state","arguments":{"pid": pid, "window_id": wid, "capture_mode": "ax"}}
    }));
    let resp = d.recv();
    assert!(
        resp["error"].is_null(),
        "Protocol error from get_window_state: {resp:?}"
    );
    let element_count = resp["result"]["structuredContent"]["element_count"]
        .as_u64()
        .unwrap_or(0);
    if element_count == 0 {
        eprintln!("No AX elements — skipping set_value test");
        return;
    }
    let snapshot_id = resp["result"]["structuredContent"]["snapshot_id"]
        .as_str()
        .expect("get_window_state snapshot_id")
        .to_owned();

    // set_value on element 0 — this is the document / text area in a new TextEdit document.
    // 要素 0 に set_value を呼ぶ。TextEdit の
    // 新規文書では、これが文書のテキスト領域に当たる。
    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":6,"method":"tools/call",
        "params":{"name":"set_value","arguments":{"pid": pid, "window_id": wid, "element_index": 0, "snapshot_id": snapshot_id, "value": "cua-test-value"}}
    }));
    let resp = d.recv();
    // set_value may fail if element 0 is not settable; accept tool-level errors but not protocol errors.
    // 要素 0 に値を設定できない場合、set_value が失敗することが
    // ある。ツール側のエラーは許容し、プロトコルエラーは認めない。
    assert!(
        resp["error"].is_null(),
        "Protocol error from set_value: {resp:?}"
    );
    let content = resp["result"]["content"].as_array().expect("content array");
    assert!(!content.is_empty(), "set_value returned empty content");
}
