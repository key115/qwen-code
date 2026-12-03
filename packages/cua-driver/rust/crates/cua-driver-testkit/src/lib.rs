//! Shared test harness for cua-driver integration tests.
//!
//! Before this crate, every `tests/*.rs` re-implemented the same machinery:
//! `workspace_root()` / `driver_binary()` (×9), the JSON-RPC-over-stdio client
//! (`send`/`call`/`init`, ×10), the Windows kill-on-close Job Object reaper
//! (×2), and the `result_text`/`is_error` response accessors. This crate is the
//! single home for all of it.
//!
//! ## Two transports, one shape
//! cua-driver is driven two ways, and a test should be able to target either:
//!   - **MCP** ([`McpDriver`]) — one long-lived `cua-driver` stdio proxy backed
//!     by a test-owned daemon. State persists in the daemon.
//!     Returns the `{"result":{"content",…,"structuredContent"}}` envelope.
//!   - **CLI** ([`CliDriver`]) — a fresh `cua-driver call <tool> <json>` process
//!     per action, backed by the same test-owned daemon. Prints
//!     `structuredContent` (or text) directly, NOT the JSON-RPC envelope.
//!
//! Both implement [`Driver`] and normalize their differing payloads into one
//! [`ToolResponse`], so a scenario reads `resp.text()` / `resp.structured()` /
//! `resp.is_error()` regardless of transport. This is what makes the
//! transport axis (CLI vs MCP) testable instead of MCP-only.
//!
//! ## Child hygiene
//! [`ChildReaper`] kills every spawned child on drop. On Windows it also assigns
//! them to a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` job, so the OS reaps the whole
//! tree even on panic / SIGKILL / Ctrl-C — no orphaned windows or held ports.
//!
//! ## Relocated runners
//!
//! The testkit normally discovers the driver and staged apps under the Cargo
//! workspace. CI runners that build those artifacts in an immutable or remote
//! workspace can override the paths with `CUA_TEST_DRIVER_BIN`,
//! `CUA_TEST_APPS_ROOT`, and `CUA_TEST_WORKSPACE_ROOT`. These variables affect
//! tests only; they are never read by the shipped driver.
//!
//! cua-driver の統合テストで共用するハーネス。
//!
//! このクレートの導入前は、`tests/*.rs` ごとに同じ処理を実装していた。
//! `workspace_root()` と `driver_binary()` は 9 か所、標準入出力で JSON-RPC を
//! 扱うクライアント（`send`、`call`、`init`）は 10 か所、Windows で Job Object を
//! 閉じるときに子を回収する処理は 2 か所に重複していた。応答から
//! `result_text` や `is_error` を取り出す処理も含め、このクレートに集約した。
//!
//! ## 二つの通信方式で共通の応答を扱う
//! cua-driver を操作する方法は二つあり、どちらも同じテストの対象にできる。
//!   - **MCP**（[`McpDriver`]）では、テストが所有するデーモンに長時間接続
//! する `cua-driver` の標準入出力プロキシを一つ使う。状態はデーモンに残り、
//! 応答は `{"result":{"content",…,"structuredContent"}}` のエンベロープに入る。
//!   - **CLI**（[`CliDriver`]）では、同じテスト用デーモンに対して操作ごと
//! に新しい `cua-driver call <tool> <json>` プロセスを起動する。JSON-RPC
//! エンベロープは出力せず、`structuredContent` またはテキストを直接出力する。
//!
//! どちらも [`Driver`] を実装し、異なる形式のペイロードを
//! 一つの [`ToolResponse`] に正規化する。シナリオでは通信方式に
//! 関係なく `resp.text()`、`resp.structured()`、`resp.is_error()` を
//! 使えるため、MCP だけでなく CLI でも同じ動作を検証できる。
//!
//! ## 子プロセスの後始末
//! [`ChildReaper`] は破棄時に、起動した子プロセスをすべて終了させる。Windows では
//! `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` を設定したジョブにも登録するため、パニック、SIGKILL、
//! Ctrl-C で終了しても OS がプロセスツリー全体を回収する。ウィンドウや使用中のポートを残さない。
//!
//! ## 成果物が別の場所にあるランナー
//!
//! 通常、テストキットは Cargo ワークスペース内でドライバーと
//! 準備済みのアプリを探す。変更できないワークスペースやリモートの
//! ワークスペースでビルドする CI ランナーは、`CUA_TEST_DRIVER_BIN`、
//! `CUA_TEST_APPS_ROOT`、`CUA_TEST_WORKSPACE_ROOT` で場所を指定できる。
//! これらはテスト専用であり、配布されるドライバーが読み取ることはない。

// 【補足】このファイルの役割: クレート cua-driver-testkit のエントリーポイント（Java でいう
// パッケージの公開 API をまとめる場所）。`mod x;` はサブモジュール x.rs を読み込む宣言で、
// `pub mod` はモジュールごと外部に公開、`mod` だけなら非公開。
// 非公開モジュールの中身は下の `pub use` で必要な型・関数だけを再公開している
// （利用側は `cua_driver_testkit::McpDriver` のように短いパスで使える）。
// 主な利用者は `crates/cua-driver/tests/` 配下の統合テスト・E2E テスト（dev-dependency として参照）。
pub mod ax;
mod browser_fixture;
mod cli;
mod daemon;
mod driver;
pub mod e2e;
mod journal;
mod mcp;
pub mod observer;
mod paths;
mod raw;
mod reaper;
mod response;
pub mod sentinel;
mod windows_setup;

pub use browser_fixture::BrowserFixtureServer;
pub use cli::CliDriver;
pub use driver::{BehaviorRecording, Driver};
pub use journal::FixtureJournal;
pub use mcp::McpDriver;
pub use paths::{driver_binary, harness_app, workspace_root};
pub use raw::RawDriver;
pub use reaper::{spawn_in_job, ChildReaper};
pub use response::ToolResponse;

use std::time::Duration;

/// Hard ceiling on any single tool call: a hung driver becomes a fast, localized
/// failure instead of an indefinite wall-clock hang.
///
/// 個々のツール呼び出しに設ける厳格な時間上限。ドライバーが応答し
/// なくなっても無期限に待たず、問題の呼び出しを早期に失敗として報告する。
// 【補足】mcp.rs の call_raw() / initialize() などで recv_timeout の上限として使われる。
pub const CALL_TIMEOUT: Duration = Duration::from_secs(25);
