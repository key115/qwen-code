//! MCP JSON-RPC 2.0 server over stdio — platform-independent core.
//!
//! Implements the Model Context Protocol (MCP) 2024-11-05 over stdio,
//! matching the interface of `packages/cua-driver` (Swift/macOS) and
//! `CuaDriver.Win` (.NET/Windows).
//!
//! # Protocol
//! - Line-delimited JSON-RPC 2.0 on stdin/stdout
//! - Methods: `initialize`, `notifications/initialized`, `tools/list`, `tools/call`
//! - Each request has `jsonrpc: "2.0"`, `id` (any), `method`, optional `params`
//! - Notifications (no `id`) are silently ignored
//!
//! 標準入出力で動作する MCP JSON-RPC 2.0 サーバーの、プラットフォーム共通の中核実装。
//!
//! 標準入出力で Model Context Protocol（MCP）2024-11-05 を実装する。
//! `packages/cua-driver`（Swift/macOS）および `CuaDriver.Win`
//! （.NET/Windows）と同じインターフェイスを提供する。
//!
//! # プロトコル
//! - 標準入力と標準出力で、改行区切りの JSON-RPC 2.0 を扱う。
//! - メソッドは `initialize`、`notifications/initialized`、`tools/list`、`tools/call`。
//! - 要求には `jsonrpc: "2.0"`、`id`（任意の値）、`method` を含め、必要に応じて `params` を指定する。
//! - `id` のない通知は応答せず読み飛ばす。

pub const RESPONSIBILITY_DISCLAIMED_ENV: &str = "CUA_DRIVER_RS_RESPONSIBILITY_DISCLAIMED";

/// Embedded mode (`CUA_DRIVER_EMBEDDED=1` / `--embedded`): the daemon runs as
/// a direct child of a host app and stays in its TCC responsibility chain —
/// no disclaim re-exec, standalone-app relaunch, or permission prompts.
/// See `Skills/cua-driver/EMBEDDING.md`.
///
/// Caller-controlled, which is safe only because embedded mode strictly
/// REMOVES capability claims; it must never feed into the `driver-daemon`
/// attribution decision (`permission_source` in platform-macos).
///
/// 埋め込みモード（`CUA_DRIVER_EMBEDDED=1` または `--embedded`）では、
/// デーモンはホストアプリの直接の子として起動し、TCC が責任主体を判定する
/// 親子関係を保つ。責任を切り離すための再実行、スタンドアロンアプリとしての
/// 再起動、権限プロンプトは行わない。`Skills/cua-driver/EMBEDDING.md` を参照。
///
/// この値を呼び出し元が指定しても安全なのは、埋め込みモードでは
/// 要求できる機能が減るだけだからである。`driver-daemon` への
/// 帰属判断（platform-macos の `permission_source`）に使ってはならない。
pub const EMBEDDED_ENV: &str = "CUA_DRIVER_EMBEDDED";

/// Advisory label for the embedding host's bundle id, echoed in
/// `check_permissions` output. NOT a trust signal — trust comes from the
/// OS responsibility chain.
///
/// 埋め込みホストのバンドル ID を示す参考用のラベル。
/// `check_permissions` の出力にも表示する。信頼できるかどうかの
/// 根拠は、OS が認定する責任主体の連鎖に求める。
pub const HOST_BUNDLE_ID_ENV: &str = "CUA_DRIVER_HOST_BUNDLE_ID";

/// Internal embedded-host contract: when set to the exact value `1`, the
/// daemon treats EOF on stdin as proof that its owning host has exited. The
/// Rust SDK sets this only on the directly-spawned `serve` child; MCP proxies
/// continue to use stdin for JSON-RPC and never set it.
///
/// 埋め込みホスト内部の契約。この値が厳密に `1` なら、
/// デーモンは標準入力の EOF を所有元ホストが終了した証拠とする。
/// Rust SDK は直接起動した `serve` の子だけにこの値を設定する。
/// MCP プロキシは標準入力を JSON-RPC に使い、この値を設定しない。
pub const PARENT_LIVENESS_STDIN_ENV: &str = "CUA_DRIVER_PARENT_LIVENESS_STDIN";

/// Only the exact value `1` counts — fail-safe for anything else.
///
/// 値が厳密に `1` の場合だけ有効にする。ほかの値では安全な既定の動作を選ぶ。
pub fn embedded_mode() -> bool {
    std::env::var_os(EMBEDDED_ENV).is_some_and(|v| v == "1")
}

/// Parent-EOF shutdown is valid only for a directly embedded daemon. Requiring
/// both sentinels prevents an ambient variable from changing ordinary
/// standalone or MCP stdin behavior.
///
/// 親からの EOF を終了の合図にできるのは、ホストが直接埋め込んだ
/// デーモンだけである。二つの条件をともに要求し、環境に残った変数が
/// 通常の単独実行や MCP の標準入力の挙動を変えるのを防ぐ。
pub fn parent_liveness_stdin_enabled() -> bool {
    embedded_mode() && std::env::var_os(PARENT_LIVENESS_STDIN_ENV).is_some_and(|value| value == "1")
}

pub mod action_record;
pub mod action_target;
pub mod authorization;
pub mod background_input;
pub mod browser;
pub mod capture_mode;
pub mod capture_scope;
pub mod cdp;
pub mod clipboard;
mod computer_use;
pub mod consent;
pub mod coord_norm;
pub mod cursor_events;
pub mod cursor_sampler;
pub mod daemon;
pub mod desktop_keyboard;
pub mod element_cache;
pub mod element_query;
pub mod element_token;
pub mod expectation;
pub mod ffmpeg_install;
pub mod health_report;
pub mod image_utils;
pub mod model_payload;
pub mod observation_revision;
pub mod page;
pub mod pip_hook;
pub mod policy;
pub mod protocol;
pub mod recording;
pub mod recording_loader;
pub mod recording_render;
pub mod recording_tools;
pub mod recording_zoom;
pub mod server;
pub mod session;
pub mod session_authorization;
pub mod session_manifest;
pub mod session_tools;
pub mod socket_io;
pub mod text_sanitize;
pub mod tool;
pub mod tool_args;
pub mod tool_schema;
pub mod video;
pub mod video_ffmpeg;
pub mod window_inspection;
pub mod window_target;

pub use cua_driver_contract::{CaptureScope, EscalationReason};
pub use recording::RecordingSession;
