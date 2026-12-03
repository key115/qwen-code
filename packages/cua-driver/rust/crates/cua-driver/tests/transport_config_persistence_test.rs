//! Transport axis: `set_config` visibility across the CLI vs MCP transports.
//!
//! This is the one behavior that only shows up when a test covers BOTH
//! transports, so it lives on the shared testkit `Driver` abstraction:
//!
//!   - **CLI** (`CliDriver`) starts a fresh shell process for each call, but all
//!     calls go through one test-owned daemon.
//!   - **MCP** (`McpDriver`) is one long-lived proxy connection to its own
//!     test-owned daemon.
//!
//! Uses `max_image_dimension` as the persisted key. `capture_mode` /
//! `capture_scope` are NO LONGER settings (`capture_scope` is per-session), so
//! `max_image_dimension` is the remaining
//! disk-persisted config field and the right probe for this transport behavior.
//!
//! Both tests are `#[ignore]`: they mutate the real on-disk config, so they
//! save the prior value and restore it. Run explicitly:
//!   cargo test -p cua-driver --test transport_config_persistence_test -- --ignored --nocapture
//!
//! 通信手段ごとの検証。CLI と MCP で `set_config` の
//! 結果が後続の呼び出しから見えるかを調べる。
//!
//! この動作は両方の通信手段をテストして初めて確認できるため、
//! 共通のテストキットの `Driver` 抽象化を使う。
//!
//! - **CLI**（`CliDriver`）は呼び出しごとに新しいシェルプロセスを
//! 起動する。すべての呼び出しは一つのテスト専用デーモンを経由する。
//! - **MCP**（`McpDriver`）は、そのテストが所有する
//! デーモンと長期間保持する1本のプロキシ接続を使う。
//!
//! 永続化を確認するキーには `max_image_dimension` を使う。
//! `capture_mode` と `capture_scope` は設定項目ではなくなり、`capture_scope` は
//! セッション単位となった。ディスクに永続化される設定フィールドとして
//! 残っている `max_image_dimension` が、この通信手段ごとの動作を調べるのに適している。
//!
//! 両方とも `#[ignore]` のテスト。ディスク上の実設定を書き換えるため、
//! 以前の値を保存して元に戻す。明示的に実行するコマンドは上記のとおり。

// 【補足】このファイルの役割:
// cua-driver の設定変更（set_config）が、通信手段（transport）ごとに期待どおり後続の呼び出しから見えるかを確かめる。
// - CLI 経由: 呼び出しごとに別プロセスでも、共有デーモンを通じて設定が引き継がれること
// - MCP 経由: 1 本の長寿命接続の中で、設定が後続の呼び出しに反映されること
// CliDriver / McpDriver は packages/cua-driver/rust/crates/cua-driver-testkit にある共通のテスト用ドライバー。
// 実際のディスク上の設定を書き換えるため #[ignore] にしてあり、終了時に元の値へ戻す。
// Driver はトレイト（Java のインターフェースに近い）。call はそのメソッドなので、Rust ではトレイトを
// use でスコープに入れないと呼べない。そのため直接名前を使わなくても import している。
use cua_driver_testkit::{CliDriver, Driver, McpDriver};

const KEY: &str = "max_image_dimension";
/// A distinctive probe value unlikely to be the current setting.
///
/// 現在の設定と一致する可能性が低い、識別しやすい確認用の値。
const PROBE: u64 = 1234;

// 【補足】get_config の構造化結果から max_image_dimension を数値で取り出す。
// キーが無い・数値でない場合は None（serde_json の Value は存在しないキーを参照しても
// パニックせず Null を返すので、as_u64() が None になる）。
fn config_max_dim(structured: &serde_json::Value) -> Option<u64> {
    structured[KEY].as_u64()
}

/// CLI: a `set_config` in one shell process is observed by a separate
/// `get_config` process through their shared daemon.
///
/// CLI では、あるシェルプロセスからの `set_config` が、共通の
/// デーモンを介して別の `get_config` プロセスから見えることを確認する。
#[test]
#[ignore]
fn cli_set_config_visible_across_daemon_backed_invocations() {
    // 【補足】CliDriver は call のたびに新しい `cua-driver call ...` プロセスを起動する。
    // 1 回目（set_config）と 2 回目（get_config）は別プロセスなので、値が見えるなら
    // プロセス内のメモリではなく、共有デーモン側に設定が保持されていることになる。
    let mut cli = CliDriver::new();
    if !cli.available() {
        eprintln!("[transport] driver binary not built — skipping");
        return;
    }

    // Save the current value so we can restore it.
    // 後で戻せるよう、現在の値を保存する。
    let original = config_max_dim(cli.call("get_config", serde_json::json!({})).structured());

    let set = cli.call(
        "set_config",
        serde_json::json!({ "key": KEY, "value": PROBE }),
    );
    assert!(!set.is_error(), "CLI set_config errored: {}", set.text());

    // A fresh shell process must see the daemon-owned value.
    // 新しいシェルプロセスからデーモンが保持している値が見えなければならない。
    let after = cli.call("get_config", serde_json::json!({}));
    assert_eq!(
        config_max_dim(after.structured()),
        Some(PROBE),
        "CLI set_config was not visible across daemon-backed invocations: {}",
        after.text()
    );

    // Restore.
    // 元の設定に戻す。
    if let Some(orig) = original {
        let _ = cli.call(
            "set_config",
            serde_json::json!({ "key": KEY, "value": orig }),
        );
    }
}

/// MCP: a `set_config` is visible to a later call on the SAME long-lived driver
/// (session scope). Restores the prior value before dropping the connection.
///
/// MCP では、`set_config` の結果が同じ長寿命のドライバー上の後続呼び出しから
/// 見えることを確認する（セッション単位）。接続を破棄する前に元の値を復元する。
#[test]
#[ignore]
fn mcp_set_config_visible_within_session() {
    // 【補足】let-else 構文: spawn() が None（ドライバーのバイナリやデーモンが無い）なら else 側で return し、
    // テストを黙ってスキップする。Java の「null なら早期 return」に相当する。
    let Some(mut driver) = McpDriver::spawn() else {
        return;
    };

    let original = config_max_dim(
        driver
            .call("get_config", serde_json::json!({}))
            .structured(),
    );

    let set = driver.call(
        "set_config",
        serde_json::json!({ "key": KEY, "value": PROBE }),
    );
    assert!(!set.is_error(), "MCP set_config errored: {}", set.text());

    // 【補足】同じ MCP 接続（同じセッション）で読み直し、直前の set_config の値が見えることを確認する。
    let after = driver.call("get_config", serde_json::json!({}));
    assert_eq!(
        config_max_dim(after.structured()),
        Some(PROBE),
        "MCP set_config not visible within the same session: {}",
        after.text()
    );

    if let Some(orig) = original {
        let _ = driver.call(
            "set_config",
            serde_json::json!({ "key": KEY, "value": orig }),
        );
    }
}
