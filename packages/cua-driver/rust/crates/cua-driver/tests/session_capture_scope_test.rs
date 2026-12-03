//! Transport-level contract tests for per-session capture scope.
//!
//! セッション単位のキャプチャ範囲の契約をトランスポート層で検証する。

// 【補足】このファイルの役割: セッションごとの「キャプチャ範囲（capture_scope）」ポリシーを、
// 実際の MCP（JSON-RPC over stdio）経由で検証する結合テスト。
// capture_scope は、そのセッションのエージェントがどこまで画面を観測・操作してよいかを決める:
//   - window : 個別ウィンドウ向けツール（get_window_state など）だけ使える。デスクトップ全体は不可
//   - desktop: デスクトップ全体向けツール（get_desktop_state, get_screen_size など）だけ使える
//   - auto   : 最初は window 扱い。escalate_session で一度 desktop に昇格すると、以後は戻れない
// 拒否された場合も JSON-RPC のエラーではなく、structuredContent.code に理由コードが入った結果として返る。
// 他のプロトコルテストと違い、spawn 失敗時は `.expect` でテスト失敗にしている（スキップしない）。

#![cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]

use cua_driver_testkit::RawDriver;
use serde_json::{json, Value};

// 【補足】tools/call 要求を 1 件送り、その応答を返す小さなヘルパー（送受信は 1 対 1 の lockstep）。
fn call(driver: &mut RawDriver, id: u64, name: &str, arguments: Value) -> Value {
    driver.send(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {"name": name, "arguments": arguments}
    }));
    driver.recv()
}

// 【補足】ポリシー拒否時の理由コード（structuredContent.code）を取り出す。成功時は None。
fn code(response: &Value) -> Option<&str> {
    response["result"]["structuredContent"]["code"].as_str()
}

#[test]
fn policies_are_isolated_immutable_and_enforced_over_mcp() {
    // This test isolates capture-scope behavior. The trusted fixture opts
    // into unrestricted mode at daemon launch so protected observation
    // consent does not mask the scope policy being exercised.
    // このテストはキャプチャ範囲の挙動だけを切り出して検証する。信頼済みのテスト用起動設定で、
    // デーモン起動時に unrestricted モードを選んでおく。そうしないと、保護された観測に対する同意確認が先に
    // 働いてしまい、ここで確かめたいスコープのポリシーが見えなくなる。
    //
    // 【補足】検証の流れ:
    //   1. auto / window / desktop の 3 セッションを作る
    //   2. 各スコープで許可されないツールが、対応する理由コードで拒否されることを確認する
    //      （auto→desktop_escalation_required、window→desktop_scope_disabled、desktop→window_scope_disabled）
    //   3. auto セッションを desktop に昇格させ、以後 window 系ツールが永久に拒否され、
    //      復旧方法（end_session して新しい id で start_session）を示すメッセージが返ることを確認する
    //   4. 既存セッションのスコープを start_session で変えようとすると session_policy_conflict になる（不変）
    //   5. end_session 後に同じ id で start_session すると、新しいスコープで復活（revived）できる
    let mut driver = RawDriver::spawn_with_env(&[
        ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
        ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
    ])
    .expect("spawn source-built driver");
    driver.send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    driver.recv();

    for (id, session, scope) in [
        (2, "scope-auto", "auto"),
        (3, "scope-window", "window"),
        (4, "scope-desktop", "desktop"),
    ] {
        let response = call(
            &mut driver,
            id,
            "start_session",
            json!({"session": session, "capture_scope": scope}),
        );
        assert_eq!(
            response["result"]["structuredContent"]["capture_scope"], scope,
            "start_session failed: {response}"
        );
    }

    let auto_desktop = call(
        &mut driver,
        5,
        "get_desktop_state",
        json!({"session": "scope-auto"}),
    );
    assert_eq!(code(&auto_desktop), Some("desktop_escalation_required"));

    let window_desktop = call(
        &mut driver,
        6,
        "get_desktop_state",
        json!({"session": "scope-window"}),
    );
    assert_eq!(code(&window_desktop), Some("desktop_scope_disabled"));

    let window_screen_size = call(
        &mut driver,
        60,
        "get_screen_size",
        json!({"session": "scope-window"}),
    );
    assert_eq!(code(&window_screen_size), Some("desktop_scope_disabled"));
    let desktop_screen_size = call(
        &mut driver,
        61,
        "get_screen_size",
        json!({"session": "scope-desktop"}),
    );
    assert!(
        code(&desktop_screen_size).is_none(),
        "desktop scope should permit global screen geometry: {desktop_screen_size}"
    );

    let desktop_window = call(
        &mut driver,
        7,
        "get_window_state",
        json!({"session": "scope-desktop"}),
    );
    assert_eq!(code(&desktop_window), Some("window_scope_disabled"));

    let escalated = call(
        &mut driver,
        8,
        "escalate_session",
        json!({
            "session": "scope-auto",
            "reason": "foreground_ineffective",
            "detail": "window ladder exhausted"
        }),
    );
    assert_eq!(
        escalated["result"]["structuredContent"]["effective_scope"],
        "desktop"
    );
    let auto_window = call(
        &mut driver,
        9,
        "get_window_state",
        json!({"session": "scope-auto"}),
    );
    assert_eq!(code(&auto_window), Some("window_scope_disabled"));
    assert_eq!(
        auto_window["result"]["structuredContent"],
        json!({
            "session": "scope-auto",
            "capture_scope": "auto",
            "effective_scope": "desktop",
            "desktop_unlocked": true,
            "escalation_reason": "foreground_ineffective",
            "escalation_detail": "window ladder exhausted",
            "code": "window_scope_disabled"
        })
    );
    assert_eq!(
        auto_window["result"]["content"][0]["text"],
        "window-scope tool 'get_window_state' is disabled because escalation to desktop scope is permanent for session 'scope-auto'; to recover, call end_session for session 'scope-auto', then call start_session with a new session id"
    );

    let conflict = call(
        &mut driver,
        10,
        "start_session",
        json!({"session": "scope-window", "capture_scope": "desktop"}),
    );
    assert_eq!(code(&conflict), Some("session_policy_conflict"));

    let ended = call(
        &mut driver,
        11,
        "end_session",
        json!({"session": "scope-window"}),
    );
    assert_eq!(ended["result"]["structuredContent"]["active"], false);
    let revived = call(
        &mut driver,
        12,
        "start_session",
        json!({"session": "scope-window", "capture_scope": "desktop"}),
    );
    assert_eq!(revived["result"]["structuredContent"]["revived"], true);
    assert_eq!(
        revived["result"]["structuredContent"]["capture_scope"],
        "desktop"
    );
}

#[test]
fn persistent_capture_scope_key_is_retired() {
    // 【補足】かつて set_config で全体設定として保存できた capture_scope が廃止されたことを確認する。
    // 古いクライアントが設定しようとすると config_key_retired が返り、代替手段として
    // "action.target" が示される。黙って無視すると、利用者は設定が効いていると誤解するため。
    let mut driver = RawDriver::spawn().expect("spawn source-built driver");
    driver.send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    driver.recv();
    let response = call(
        &mut driver,
        2,
        "set_config",
        json!({"key": "capture_scope", "value": "desktop"}),
    );
    assert_eq!(code(&response), Some("config_key_retired"));
    assert_eq!(
        response["result"]["structuredContent"]["replacement"],
        "action.target"
    );
}
