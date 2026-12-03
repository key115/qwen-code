//! Pure `tools/list` schema-shape assertions.
//!
//! These never invoke a tool — they only inspect the advertised inputSchemas:
//! that `type_text_chars` is hidden, the `list_windows.on_screen_only` knob, the
//! `set_agent_cursor_motion` Bezier knobs, delivery and scope enums, and the
//! `set_config.capture_mode` enum and the per-session capture-scope contract.
//!
//! `tools/list` が返すスキーマの構造だけを検証する。
//!
//! ツールの呼び出しは行わず、公開された inputSchema だけを調べる。`type_text_chars` が
//! 非表示であること、`list_windows.on_screen_only` の設定、`set_agent_cursor_motion` の
//! ベジェ曲線のパラメーター、入力送信と対象範囲の列挙値、さらに `set_config.capture_mode` の
//! 列挙値とセッション別のキャプチャー範囲に関する取り決めを確認する。

#![cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]

use cua_driver_testkit::{Driver, McpDriver, RawDriver};
use std::collections::BTreeSet;

// 【補足】このファイルの役割: tools/list で公開される各ツールの inputSchema（JSON Schema 形式の引数定義）が、
// 決められた形を保っているかを確認する。LLM はこのスキーマを読んで引数を組み立てるため、
// フィールドや列挙値（enum）が消えると、エージェントはその機能を使えなくなる（コードは動いても「見えない」状態）。
// 【注意: 実装との差異】冒頭の説明は「ツールは呼び出さない」とあるが、下の
// legacy_page_mutation_requires_unrestricted_launch_and_operator_opt_in と linux_cursor_motion_knobs_are_applied は
// 実際に tools/call でツールを呼び出している。スキーマだけを見るのは tools_list_schema_shape のみ。

#[test]
fn tools_list_schema_shape() {
    //! `type_text_chars` is an accepted-but-deprecated invoke alias that stays
    //! HIDDEN from tools/list on every platform (the live Windows roster carries
    //! no `type_text_chars` either — the old Windows mirror asserted it was
    //! exposed, but that had never been run). The advertised schemas must still
    //! carry their expected knobs.
    //!
    //! `type_text_chars` は呼び出し時には受け付ける非推奨の別名であり、すべての
    //! プラットフォームで tools/list から隠しておく。現在の Windows の一覧に
    //! も `type_text_chars` はない。旧 Windows 版のテストは公開される想定だったが、
    //! 実行されていなかった。公開スキーマには従来のパラメーターが残っている必要がある。
    let mut d = RawDriver::spawn().expect("spawn source-built driver for schema test");

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    d.recv();

    d.send(&serde_json::json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}));
    let list_resp = d.recv();
    let tools = list_resp["result"]["tools"]
        .as_array()
        .expect("tools array");

    // 【補足】2 つの小さなヘルパー（クロージャ。Java のラムダに相当し、外側の tools を参照できる）。
    // - properties(name): 指定ツールの inputSchema.properties を返す。見つからなければ panic。
    // - enum_contains(schema, v): スキーマの enum 配列に v が含まれるか。
    let properties = |name: &str| {
        &tools
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap_or_else(|| panic!("{name} not found in tools/list"))["inputSchema"]
            ["properties"]
    };
    let enum_contains = |schema: &serde_json::Value, expected: &str| {
        schema["enum"]
            .as_array()
            .map(|values| values.iter().any(|value| value.as_str() == Some(expected)))
            .unwrap_or(false)
    };

    // Deprecated alias is hidden from tools/list (accepted at invoke time only).
    // 非推奨の別名は tools/list に現れず、実行時の別名としてのみ受け付ける。
    assert!(
        tools.iter().all(|t| t["name"] != "type_text_chars"),
        "type_text_chars should be hidden from tools/list"
    );

    // Browser v1 is a cross-platform source-owned surface. Keep its full
    // roster, capability inputs, and read-only boundary pinned at the spawned
    // driver layer so platform registration drift cannot pass core-only tests.
    // browser v1 はソースツリーで管理するプラットフォーム共通のインターフェース。ツール一覧全体、
    // 能力の入力条件、読み取り専用の境界を実際に起動したドライバーの層で固定する。
    // これにより、OS ごとの登録内容がずれてもコア単体のテストだけでは見逃すという事態を防ぐ。
    for name in [
        "get_browser_state",
        "browser_prepare",
        "browser_navigate",
        "browser_click",
        "browser_type",
    ] {
        assert!(
            tools.iter().any(|tool| tool["name"] == name),
            "browser tool {name} missing from tools/list"
        );
    }
    let browser_state = tools
        .iter()
        .find(|tool| tool["name"] == "get_browser_state")
        .expect("get_browser_state not found in tools/list");
    assert_eq!(
        browser_state["annotations"]["readOnlyHint"], true,
        "get_browser_state must remain side-effect free"
    );
    for field in ["pid", "window_id", "target_id", "tab_id", "session"] {
        assert!(
            browser_state["inputSchema"]["properties"][field].is_object(),
            "get_browser_state schema missing {field}"
        );
    }
    assert_eq!(
        browser_state["inputSchema"]["properties"]["include_screenshot"]["default"], false,
        "get_browser_state should advertise opt-in exact-tab capture"
    );
    for (name, required) in [
        ("browser_prepare", &["pid"][..]),
        ("browser_navigate", &["target_id", "tab_id", "url"][..]),
        ("browser_click", &["target_id", "tab_id"][..]),
        ("browser_type", &["target_id", "tab_id", "ref", "text"][..]),
    ] {
        let tool = tools
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap_or_else(|| panic!("{name} not found in tools/list"));
        assert_eq!(
            tool["annotations"]["readOnlyHint"], false,
            "{name} must remain a mutation"
        );
        assert!(
            tool["inputSchema"]["properties"]["session"].is_object(),
            "{name} schema must expose the public session field"
        );
        let advertised = tool["inputSchema"]["required"]
            .as_array()
            .unwrap_or_else(|| panic!("{name} required fields missing"));
        for field in required {
            assert!(
                advertised.iter().any(|value| value.as_str() == Some(field)),
                "{name} schema missing required field {field}: {advertised:?}"
            );
        }
    }

    // 【補足】delivery_mode（background=前面に出さず裏で入力 / foreground=前面に出して入力）を受け付けるツールの確認。
    // 次の 3 つが「完全に同じ集合」であることを求める:
    //   1. DELIVERY_MODE_TOOLS（このテストの期待リスト）
    //   2. inputSchema に delivery_mode フィールドを持つツール
    //   3. capabilities に input.delivery_mode を宣言するツール
    // スキーマと機能宣言がずれると、機能宣言で振り分ける利用側が「使えないツールを選ぶ」「使えるのに選ばない」事故を起こす。
    // BTreeSet はソート済み集合（Java の TreeSet 相当）。assert_eq! で比較したとき差分が読みやすい。
    const DELIVERY_MODE_TOOLS: &[&str] = &[
        "click",
        "double_click",
        "right_click",
        "drag",
        "type_text",
        "press_key",
        "hotkey",
        "scroll",
        "browser_dialog",
    ];
    for tool in DELIVERY_MODE_TOOLS {
        let delivery = &properties(tool)["delivery_mode"];
        assert!(
            enum_contains(delivery, "background") && enum_contains(delivery, "foreground"),
            "{tool}.delivery_mode should advertise background and foreground: {delivery:?}"
        );
    }
    let schema_tools: BTreeSet<&str> = tools
        .iter()
        .filter(|tool| tool["inputSchema"]["properties"]["delivery_mode"].is_object())
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    let capability_tools: BTreeSet<&str> = tools
        .iter()
        .filter(|tool| {
            tool["capabilities"].as_array().is_some_and(|capabilities| {
                capabilities
                    .iter()
                    .any(|capability| capability == "input.delivery_mode")
            })
        })
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    let expected_tools: BTreeSet<&str> = DELIVERY_MODE_TOOLS.iter().copied().collect();
    assert_eq!(
        schema_tools, expected_tools,
        "unexpected delivery_mode schema set"
    );
    assert_eq!(
        capability_tools, expected_tools,
        "input.delivery_mode must match the exact runtime schema support set"
    );
    assert_eq!(
        list_resp["result"]["capability_version"], "1",
        "adding one capability token is additive and must not bump the vocabulary version"
    );
    // Session capture scope remains advertised only for compatibility. New
    // clients choose one typed window or desktop target on each action.
    // セッションのキャプチャー範囲は互換性のために引き続き公開している。新しいクライアントは
    // アクションごとに、型を明示したウィンドウまたはデスクトップの対象を一つ選ぶ。
    let capture_scope = &properties("start_session")["capture_scope"];
    for expected in ["auto", "window", "desktop"] {
        assert!(
            enum_contains(capture_scope, expected),
            "start_session.capture_scope should advertise {expected}: {capture_scope:?}"
        );
    }
    assert!(
        tools.iter().any(|tool| tool["name"] == "escalate_session"),
        "escalate_session missing from tools/list"
    );
    assert!(
        tools.iter().any(|tool| tool["name"] == "get_session_state"),
        "get_session_state missing from tools/list"
    );
    assert!(
        properties("set_config")["capture_scope"].is_null(),
        "persistent set_config.capture_scope must remain retired"
    );
    // 【補足】新方式: 操作ごとに scope（window=対象ウィンドウだけ / desktop=デスクトップ全体）を指定できることの確認。
    // 一方、設定として永続化する set_config.capture_scope は廃止済みで、復活していないことを上で確認している。
    for action in [
        "click",
        "type_text",
        "press_key",
        "hotkey",
        "scroll",
        "drag",
        "move_cursor",
    ] {
        let scope = &properties(action)["scope"];
        assert!(
            enum_contains(scope, "window") && enum_contains(scope, "desktop"),
            "{action}.scope should advertise window and desktop: {scope:?}"
        );
    }

    // list_windows schema has on_screen_only.
    // list_windows のスキーマに on_screen_only がある。
    let lw = tools
        .iter()
        .find(|t| t["name"] == "list_windows")
        .expect("list_windows not found in tools/list");
    assert!(
        lw["inputSchema"]["properties"]["on_screen_only"].is_object(),
        "list_windows schema missing on_screen_only: {:?}",
        lw["inputSchema"]["properties"]
    );

    // set_agent_cursor_motion has the Bezier motion knobs.
    // set_agent_cursor_motion にベジェ曲線で動きを指定するパラメーターがある。
    let sacm = tools
        .iter()
        .find(|t| t["name"] == "set_agent_cursor_motion")
        .expect("set_agent_cursor_motion not found in tools/list");
    let sacm_props = &sacm["inputSchema"]["properties"];
    for knob in &[
        "arc_size",
        "spring",
        "glide_duration_ms",
        "dwell_after_click_ms",
        "idle_hide_ms",
    ] {
        assert!(
            sacm_props[knob].is_object(),
            "set_agent_cursor_motion schema missing {knob}: {sacm_props:?}"
        );
    }

    // capture_mode enum restriction. On macOS, capture_mode is a per-call param
    // on get_window_state (removed from set_config — behavior knobs are per-call
    // now, not settings). On Windows it is still also a set_config field.
    // capture_mode の列挙値の制約。macOS では capture_mode は get_window_state の呼び出し
    // ごとのパラメーターで、set_config からは削除済み。動作の指定は設定として保持せず、
    // 呼び出しごとに行う。Windows では今も set_config のフィールドとしても扱う。
    #[cfg(target_os = "macos")]
    {
        let gws = tools
            .iter()
            .find(|t| t["name"] == "get_window_state")
            .expect("get_window_state not found in tools/list");
        assert!(
            gws["inputSchema"]["properties"]["capture_mode"]["enum"].is_array(),
            "get_window_state capture_mode should have enum: {:?}",
            gws["inputSchema"]["properties"]
        );
    }
    #[cfg(target_os = "windows")]
    {
        let sc = tools
            .iter()
            .find(|t| t["name"] == "set_config")
            .expect("set_config not found in tools/list");
        assert!(
            sc["inputSchema"]["properties"]["capture_mode"]["enum"].is_array(),
            "set_config capture_mode should have enum: {:?}",
            sc["inputSchema"]["properties"]
        );
    }
}

// 【補足】page ツールの enable_javascript_apple_events（ブラウザに AppleScript からの JavaScript 実行を許可させる、
// ブラウザ設定を書き換える危険な旧操作）が、多段の関門を通らないと実行されないことを確認する。
// 1. 既定の起動では「requires unrestricted mode」で拒否される（信頼された起動設定が必要だと分かるメッセージ）。
// 2. unrestricted + 危険承認 + 旧機能有効化の 3 つの環境変数を付けて起動しても、
//    user_has_confirmed_enabling=false のままなら「ユーザー確認が必要」で拒否される。
// 3. そのとき「disabled by default」が出ないこと＝デーモンが起動時の環境変数を確かに読んでいることも確認する。
// 内側の { ... } ブロックは、最初の driver をブロック終了時に drop（プロセス終了）させるためのスコープ。
#[test]
fn legacy_page_mutation_requires_unrestricted_launch_and_operator_opt_in() {
    let args = serde_json::json!({
        "action": "enable_javascript_apple_events",
        "user_has_confirmed_enabling": false
    });

    {
        let mut driver = McpDriver::spawn().expect("spawn default source-built driver");
        let response = driver.call("page", args.clone());
        assert!(response.is_error(), "mutation must refuse by default");
        assert!(
            response.text().contains("requires unrestricted mode"),
            "default refusal must name the trusted launch gate: {}",
            response.text()
        );
    }

    let mut driver = McpDriver::spawn_with_env(&[
        ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
        ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
        ("CUA_DRIVER_ENABLE_LEGACY_PAGE_MUTATIONS", "1"),
    ])
    .expect("spawn source-built driver with unrestricted legacy compatibility enabled");
    let response = driver.call("page", args);
    assert!(
        response.is_error(),
        "unconfirmed mutation must still refuse"
    );
    assert!(
        response
            .text()
            .contains("Set user_has_confirmed_enabling=true"),
        "enabled daemon should reach the explicit confirmation gate: {}",
        response.text()
    );
    assert!(
        !response.text().contains("disabled by default"),
        "the daemon did not observe its startup environment: {}",
        response.text()
    );
}

// 【補足】Linux 専用。スキーマに載っているカーソル動作パラメーター（ベジェ曲線の膨らみ arc_size、ばね係数 spring、
// 移動時間など）が、宣言だけでなく実際に受け付けられて設定値として反映されることを、応答の structuredContent で確認する。
#[test]
#[cfg(target_os = "linux")]
fn linux_cursor_motion_knobs_are_applied() {
    let mut driver = RawDriver::spawn().expect("spawn source-built Linux driver");
    driver.send(&serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {}
    }));
    driver.recv();

    driver.send(&serde_json::json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": {
            "name": "set_agent_cursor_motion",
            "arguments": {
                "session": "schema-linux",
                "arc_size": 0.4,
                "spring": 0.85,
                "glide_duration_ms": 500,
                "dwell_after_click_ms": 200,
                "idle_hide_ms": 5000
            }
        }
    }));
    let response = driver.recv();
    assert!(
        !response["result"]["isError"].as_bool().unwrap_or(false),
        "Linux cursor motion update failed: {response:?}"
    );
    let structured = &response["result"]["structuredContent"];
    assert_eq!(structured["session"].as_str(), Some("schema-linux"));
    assert_eq!(structured["motion"]["arc_size"].as_f64(), Some(0.4));
    assert_eq!(
        structured["motion"]["glide_duration_ms"].as_f64(),
        Some(500.0)
    );
    assert_eq!(structured["motion"]["idle_hide_ms"].as_f64(), Some(5000.0));
}
