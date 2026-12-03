// SPDX-License-Identifier: MIT

//! Cross-platform socket proof for protected operating-system permission UI.
//!
//! OS が保護する権限確認画面について、複数の
//! プラットフォームでソケット経由の動作を検証する。

// 【補足】このファイルの役割: 権限モード standard で動くドライバーに、OS の権限確認ダイアログ
// （macOS の TCC プロンプトなど）を表示させる要求を送ると、安全側に倒して拒否される（fail closed）ことを確認する。
// - RawDriver（cua-driver-testkit の raw.rs）は実際のデーモンを起動し、本物のソケット越しに
//   JSON-RPC（MCP の行区切り JSON）を送受信するテスト用ラッパー。モックではなく実プロセスを使う。
// - OS の権限ダイアログは、信頼されたホスト（ユーザーが明示的に許可した起動元）以外から出させてはならない。
//   エージェントが勝手にダイアログを出してユーザーに「許可」を押させる攻撃を防ぐのが目的。
// - プラットフォーム条件（#![cfg]）が無いので、全 OS で実行される。

use cua_driver_testkit::RawDriver;

// 【補足】手順:
// 1. 環境変数 CUA_DRIVER_PERMISSION_MODE=standard でデーモン経由のドライバーを起動する。
// 2. MCP の initialize を送り、応答を読み捨てる（ハンドシェイク完了）。
// 3. tools/call で check_permissions を prompt=true（ダイアログを出して許可を求める）付きで呼ぶ。
// 4. 応答が isError=true かつ拒否コード os_permission_prompt_requires_trusted_host であることを確認する。
//    エラーにならずダイアログが出てしまえば「fail closed していない」としてテスト失敗。
#[test]
fn standard_mode_refuses_protected_permission_prompt_over_real_socket() {
    let mut driver = RawDriver::spawn_with_env(&[("CUA_DRIVER_PERMISSION_MODE", "standard")])
        .expect("the permission-authorization proof requires a built, spawnable driver");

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
            "name": "check_permissions",
            "arguments": {"prompt": true}
        }
    }));
    let response = driver.recv();
    assert_eq!(response["id"], 2);
    assert!(
        response["result"]["isError"].as_bool().unwrap_or(false)
            && response["result"]["structuredContent"]["refusal"]["code"]
                == "os_permission_prompt_requires_trusted_host",
        "standard mode did not fail closed: {response}"
    );
}
