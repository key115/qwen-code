//! Permission policy must shape the MCP tool roster as well as invocation.
//!
//! 権限ポリシーを MCP ツールの実行と一覧の両方に反映する必要がある。

#![cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]

use std::collections::HashSet;

use cua_driver_testkit::{driver_binary, RawDriver};
use serde_json::json;

// 【補足】このファイルの役割: 権限ポリシーファイル（CUA_DRIVER_POLICY_FILE で指定する YAML）が、
// ツールの「呼び出し可否」だけでなく MCP の tools/list（エージェントに見せるツール一覧）にも反映されることを確認する。
// - 拒否されたツールを一覧に載せたままだと、LLM が使えないツールを選んで無駄な呼び出しを繰り返してしまう。
// - 一方、条件付き許可（allow.rules + constraints）のツールは引数次第で使えるので、一覧から消してはいけない。
// - #![cfg(any(...))] は Rust の条件付きコンパイル。Linux/macOS/Windows のいずれかでのみこのファイルがビルドされる。

// 【補足】手順:
// 1. 一時ディレクトリにポリシー YAML を書く（get_config=無条件許可、get_window_state=pid 制約付き許可、list_apps=拒否）。
// 2. ドライバーのバイナリが未ビルドなら何もせず終了（実質スキップ）。
// 3. ポリシーを環境変数で渡してドライバーを起動し、initialize → tools/list を送る。
// 4. 一覧に get_config と get_window_state があり、list_apps が無いことを確認する。
// 5. 一覧に無い list_apps をあえて直接呼び、"Permission denied" で拒否されること（一覧から隠すだけで
//    呼び出しチェックが抜けていないこと）を確認する。
#[test]
fn tools_list_hides_policy_denied_tools_and_calls_stay_denied() {
    let directory = tempfile::tempdir().expect("temporary policy directory");
    let policy_path = directory.path().join("policy.yaml");
    // `get_config` is unconditionally allowed via `allow.tools`.
    // `get_window_state` is conditionally allowed via `allow.rules` with a
    // constraint.  Both must appear in `tools/list` because `tools/list`
    // should not hide tools that are *potentially* allowed.
    // `list_apps` is explicitly denied and must be absent.
    // `get_config` は `allow.tools` により無条件で許可される。
    // `get_window_state` は `allow.rules` の制約付きで許可される。
    // 許可される可能性があるツールを `tools/list` で隠してはいけないため、
    // どちらも `tools/list` に含める。明示的に拒否された `list_apps` は一覧から除く。
    std::fs::write(
        &policy_path,
        "allow:\n  tools: [get_config]\n  rules:\n    - tool: get_window_state\n      constraints:\n        pid: {allowed: [0]}\ndeny:\n  tools: [list_apps]\n",
    )
    .expect("write permission policy");
    let policy = policy_path.display().to_string();

    if !driver_binary().exists() {
        return;
    }
    let mut driver = RawDriver::spawn_with_env(&[("CUA_DRIVER_POLICY_FILE", &policy)])
        .expect("a built driver must start with the test policy");

    driver.send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}));
    driver.recv();

    driver.send(&json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}));
    let response = driver.recv();
    // 【補足】応答 JSON の result.tools 配列から name だけを集めて集合（HashSet、Java の Set<String> 相当）にする。
    // filter_map は「Some の要素だけ残す map」。name が文字列でないツールは黙って除外される。
    let names: HashSet<&str> = response["result"]["tools"]
        .as_array()
        .expect("tools/list tools array")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert!(
        names.contains("get_config"),
        "unconditionally allowed tool must remain listed: {response}"
    );
    assert!(
        names.contains("get_window_state"),
        "rule-conditionally allowed tool must remain listed even though empty-arg evaluation would deny it: {response}"
    );
    assert!(
        !names.contains("list_apps"),
        "policy-denied tool must not be advertised: {response}"
    );

    driver.send(&json!({
        "jsonrpc":"2.0",
        "id":3,
        "method":"tools/call",
        "params":{"name":"list_apps","arguments":{}}
    }));
    let response = driver.recv();
    assert_eq!(response["result"]["isError"], true);
    assert!(
        response["result"]["content"][0]["text"]
            .as_str()
            .is_some_and(|message| message.contains("Permission denied")),
        "policy-denied invocation must remain rejected: {response}"
    );
}
