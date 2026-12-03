//! MCP JSON-RPC handshake + tools/list contract tests.
//!
//! initialize handshake, the registered-tools roster, per-tool capability
//! claims, the capability/schema version envelope, and the unknown-tool /
//! unknown-action error surfaces. Split out of the old monolithic
//! `mcp_protocol_test.rs`; mac/windows pairs are merged into one fn that
//! branches only where the platforms genuinely differ.
//!
//! MCP JSON-RPC のハンドシェイクと tools/list の取り決めを検証するテスト。
//!
//! initialize のハンドシェイク、登録済みツールの一覧、ツールごとの機能の宣言、機能と
//! スキーマのバージョンを包む応答形式、未知のツールやアクションに対するエラーを扱う。
//! 従来の一体化した `mcp_protocol_test.rs` から分離した。macOS と Windows の対に
//! なっていたテストは一つの関数にまとめ、実際に OS 差があるところだけ分岐する。

#![cfg(any(target_os = "macos", target_os = "windows"))]

// 【補足】このファイルの役割: MCP（Model Context Protocol）クライアントとドライバー間の最初のやり取りと、
// ツール一覧の「形式上の約束」を守っているかを確認する。MCP は JSON-RPC 2.0 の上に乗ったプロトコルで、
// クライアント（Qwen Code などの AI エージェント）は次の順でサーバーと話す:
//   1. initialize（プロトコルバージョンやサーバー情報を交換）
//   2. notifications/initialized（通知。id が無いので応答は来ない）
//   3. tools/list（使えるツールの名前・説明・引数スキーマを取得）→ 以後 tools/call でツールを実行
// ここが壊れるとエージェントはドライバーを一切使えなくなるため、最も基礎的な回帰テストに当たる。
// RawDriver::spawn() はバイナリ未ビルドなら None を返し、各テストは let-else で何もせず終了する。

use cua_driver_testkit::RawDriver;

// 【補足】上記 1〜3 の流れを一通り実行し、各応答の jsonrpc/id/serverInfo とツール名を確認したうえで、
// 未知のメソッドには JSON-RPC 標準のエラーコード -32601（Method not found）が返ることを確認する。
#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn initialize_handshake() {
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    // 1. Send initialize request.
    // 1. initialize 要求を送る。
    d.send(&serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "clientInfo": { "name": "test-client", "version": "0.0.1" }
        }
    }));
    let resp = d.recv();
    assert_eq!(resp["jsonrpc"], "2.0");
    assert_eq!(resp["id"], 1);
    assert!(resp["result"]["protocolVersion"].is_string());
    // The server reports "cua-driver" on every platform. (The old Windows
    // mirror asserted a stale "cua-driver-rs"; it had never been run.)
    // サーバー名はどのプラットフォームでも「cua-driver」。以前の Windows 版のテストでは
    // 古い「cua-driver-rs」を期待していたが、そのテストは一度も実行されていなかった。
    assert_eq!(resp["result"]["serverInfo"]["name"], "cua-driver");

    // 2. Send notifications/initialized (no response expected).
    // 2. notifications/initialized を送る。応答は返らない。
    d.send(&serde_json::json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    }));

    // 3. Request tool list.
    // 3. ツール一覧を要求する。
    d.send(&serde_json::json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}));
    let resp = d.recv();
    assert_eq!(resp["id"], 2);
    let tools = resp["result"]["tools"].as_array().expect("tools array");
    assert!(!tools.is_empty(), "Should have at least one tool");

    // Verify tool names match reference implementation.
    // ツール名が参照実装と一致することを確認する。
    let tool_names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
    for expected in &[
        "list_apps",
        "list_windows",
        "get_window_state",
        "click",
        "type_text",
        "press_key",
    ] {
        assert!(
            tool_names.contains(expected),
            "Missing tool: {} (have: {:?})",
            expected,
            tool_names
        );
    }

    // 4. Verify unknown method returns -32601.
    // 4. 未知のメソッドで -32601 が返ることを確認する。
    d.send(&serde_json::json!({"jsonrpc": "2.0", "id": 3, "method": "unknown/method"}));
    let resp = d.recv();
    assert_eq!(resp["id"], 3);
    assert_eq!(resp["error"]["code"], -32601);
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn all_expected_tools_registered() {
    //! Verify that all tools from the reference implementation are registered.
    //! Adding a new tool to the reference requires adding it to this list.
    //!
    //! 参照実装のすべてのツールが登録されていることを確認する。
    //! 参照実装に新しいツールを加えたときは、このリストにも加える。
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}));
    let resp = d.recv();
    let tools = resp["result"]["tools"].as_array().expect("tools array");
    let names: std::collections::HashSet<&str> =
        tools.iter().filter_map(|t| t["name"].as_str()).collect();
    // 【補足】ツールを誤って登録し忘れる（あるいは削除する）と、それを前提にしたエージェントの手順が動かなくなる。
    // ここでは「最低限これだけは必ずある」ことを確認しており、一覧に余分なツールがあっても失敗にはしない。

    // Baseline roster that must be registered on every platform. (The old
    // Windows mirror additionally listed type_text_chars + screenshot, which
    // the Windows build does NOT register — a stale, never-run assertion.)
    // すべてのプラットフォームで登録されるべき基本のツール群。以前の Windows 版の
    // テストには type_text_chars と screenshot もあったが、Windows ビルドは
    // それらを登録しない。その古い検証は一度も実行されていなかった。
    let expected: &[&str] = &[
        "list_apps",
        "list_windows",
        "get_window_state",
        "launch_app",
        "click",
        "double_click",
        "right_click",
        "type_text",
        "press_key",
        "hotkey",
        "set_value",
        "scroll",
        "zoom",
        "get_screen_size",
        "get_cursor_position",
        "move_cursor",
        "set_agent_cursor_enabled",
        "set_agent_cursor_motion",
        "get_agent_cursor_state",
        "check_permissions",
        "get_config",
        "set_config",
        "get_accessibility_tree",
        "start_recording",
        "stop_recording",
        "get_recording_state",
        "replay_trajectory",
        "page",
    ];
    for name in expected {
        assert!(
            names.contains(name),
            "Missing tool: {name}  (registered: {names:?})"
        );
    }
}

#[test]
#[cfg(target_os = "macos")]
fn tools_list_includes_per_tool_capabilities() {
    //! Surface 4 contract (part 1): every entry in `tools/list` must
    //! include a `capabilities` array of dotted-namespace tokens.
    //! Downstream consumers (Hermes' cua_backend.py, Codex) dispatch
    //! by capability instead of hardcoding tool names, so this is the
    //! wire contract. Additive-only — existing keys must still be
    //! present.
    //!
    //! Surface 4 の取り決め（その1）。`tools/list` の各項目には、ドット区切りの
    //! 名前空間を持つトークンを並べた `capabilities` 配列が必要。利用側（Hermes の
    //! cua_backend.py や Codex）はツール名を固定せず、機能によって処理を振り分けるため、
    //! 通信上の取り決めになる。変更は追加だけとし、既存のキーも維持する。
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}));
    let resp = d.recv();
    let result = &resp["result"];

    let tools = result["tools"].as_array().expect("tools array");
    assert!(!tools.is_empty(), "tools array must be non-empty");

    // Every entry has a `capabilities` array (may be empty for tools
    // without a mapping in `default_capabilities_for`).
    // すべての項目に `capabilities` 配列がある。
    // `default_capabilities_for` に対応付けのないツールでは空でもよい。
    for tool in tools {
        let name = tool["name"].as_str().unwrap_or("<no name>");
        assert!(
            tool["capabilities"].is_array(),
            "tool {name:?} missing capabilities array: {tool:?}"
        );
    }

    // Specifically: `click` claims input.pointer.click + .left, and
    // `type_text` claims input.keyboard.type — these are the contracts
    // Hermes' cua_backend.py is expected to route by.
    // 具体的には、`click` は input.pointer.click と .left を、`type_text` は input.keyboard.type を
    // 宣言する。Hermes の cua_backend.py がこれらを使って呼び先を選ぶ想定。
    let click = tools
        .iter()
        .find(|t| t["name"] == "click")
        .expect("click tool must be registered");
    let click_caps: Vec<&str> = click["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        click_caps.contains(&"input.pointer.click"),
        "click missing input.pointer.click: {click_caps:?}"
    );
    assert!(
        click_caps.contains(&"input.pointer.click.left"),
        "click missing input.pointer.click.left: {click_caps:?}"
    );

    let type_text = tools
        .iter()
        .find(|t| t["name"] == "type_text")
        .expect("type_text tool must be registered");
    let tt_caps: Vec<&str> = type_text["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        tt_caps.contains(&"input.keyboard.type"),
        "type_text missing input.keyboard.type: {tt_caps:?}"
    );

    // Regression guard for additive-only contract: every pre-existing
    // top-level field on a tool entry must still be present.
    // 取り決めは追加のみという条件の回帰テスト。ツールの項目には、
    // 従来の最上位フィールドがすべて残っていなければならない。
    for tool in tools {
        let name = tool["name"].as_str().unwrap_or("<no name>");
        assert!(tool["name"].is_string(), "{name}: name missing");
        assert!(
            tool["description"].is_string(),
            "{name}: description missing"
        );
        assert!(
            tool["inputSchema"].is_object(),
            "{name}: inputSchema missing"
        );
        assert!(
            tool["annotations"].is_object(),
            "{name}: annotations missing"
        );
    }
}

#[test]
#[cfg(target_os = "macos")]
fn tools_list_includes_capability_and_schema_versions() {
    //! Surface 4 contract (part 2): top-level `tools/list` response
    //! must include `capability_version` and `schema_version` so
    //! downstream consumers (Hermes' cua_backend.py, Codex) can gate
    //! strict-vs-tolerant capability matching by version. Both pinned
    //! at "1" on first ship.
    //!
    //! Surface 4 の取り決め（その2）。`tools/list` の応答の最上位に
    //! `capability_version` と `schema_version` を含める。これにより利用側（Hermes
    //! の cua_backend.py や Codex）が、機能の厳密な照合と互換性を重視した照合を
    //! バージョンによって切り替えられる。初回リリースでは両方とも「1」に固定する。
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}));
    let resp = d.recv();
    let result = &resp["result"];

    // Both version fields default to "1" on first ship — the surface
    // is brand new, so there's no pre-existing contract to bump.
    // 追加されたばかりで変更対象となる既存の取り決めがないため、
    // 初回リリースでの二つのバージョンフィールドの既定値はどちらも「1」。
    assert_eq!(
        result["capability_version"], "1",
        "capability_version must default to \"1\" on first ship"
    );
    assert_eq!(
        result["schema_version"], "1",
        "schema_version must default to \"1\" on first ship"
    );

    // Additive guard: tools array must still be there alongside the
    // new envelope keys — old consumers that only read `tools` keep
    // working.
    // 追加だけであることを確かめる。新しく追加した応答のキーと並んでツール配列も
    // 残っていなければならない。`tools` しか読まない従来の利用側も引き続き動作する。
    assert!(
        result["tools"].is_array(),
        "tools array must still be present alongside version envelope"
    );
    assert!(
        !result["tools"].as_array().unwrap().is_empty(),
        "tools array must be non-empty"
    );
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn tools_call_unknown_tool() {
    // 【補足】存在しないツールを呼んだときの振る舞い。MCP では「ツール実行の失敗」は JSON-RPC の error ではなく、
    // result.isError=true の通常応答として返す約束になっている。こうするとエラー内容が LLM に見え、
    // LLM が別のツールを選び直すなど自分で回復できる（JSON-RPC error だとクライアント側で処理が止まりやすい）。
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": { "name": "nonexistent_tool", "arguments": {} }
    }));
    let resp = d.recv();
    // Error should be in the content with isError=true, not a protocol error.
    // エラーの詳細が isError=true のコンテンツとして
    // 返ることを確認する。プロトコル自体のエラーとは区別する。
    let is_error = resp["result"]["isError"].as_bool().unwrap_or(false);
    assert!(is_error, "Expected isError=true for unknown tool");
}

#[test]
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn page_unknown_action_error() {
    //! Verify the cross-platform `page` tool is registered and rejects an
    //! unknown action with a meaningful error.
    //!
    //! 共通の `page` ツールが登録され、未知のアクションを
    //! 理由の分かるエラーで拒否することを確認する。
    // 【補足】pid=1 / window_id=0 はダミー値。実在しない対象でも、エラー文に「unknown action」が含まれ、
    // 何が誤りかが分かることを確認している（LLM が誤りを自己修正しやすくするため）。
    // 【推測】アクション名の検証が対象ウィンドウの解決より先に行われる前提のテスト。
    let Some(mut d) = RawDriver::spawn() else {
        return;
    };

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({
        "jsonrpc":"2.0","id":2,"method":"tools/call",
        "params":{"name":"page","arguments":{
            "pid": 1,
            "window_id": 0,
            "action": "definitely_not_a_real_action"
        }}
    }));
    let resp = d.recv();

    assert!(
        resp["result"]["isError"].as_bool().unwrap_or(false),
        "expected isError=true for unknown action: {resp:?}"
    );
    let text = resp["result"]["content"][0]["text"].as_str().unwrap_or("");
    assert!(
        text.to_ascii_lowercase().contains("unknown action"),
        "error text should mention 'Unknown action': {text}"
    );
}
