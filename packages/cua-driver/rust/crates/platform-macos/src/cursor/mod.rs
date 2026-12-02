//! Agent cursor overlay — transparent click-through window.
//!
//! Public surface:
//! - `overlay::init(cfg)` — called from `register_tools_with_cursor`
//! - `overlay::run_on_main_thread()` — called from `main()` on the main thread
//! - `overlay::send_command(cmd)` — called from tool implementations
//!
//! エージェントのカーソルを、クリックが背後に届く透明なウィンドウに描画する。
//!
//! 公開インターフェース
//! - `overlay::init(cfg)` は `register_tools_with_cursor` から呼ぶ。
//! - `overlay::run_on_main_thread()` はメインスレッド上の `main()` から呼ぶ。
//! - `overlay::send_command(cmd)` は各ツールの実装から呼ぶ。

pub mod overlay;
pub mod state;

// Re-export the legacy per-instance cursor state (used by tools for multi-cursor tracking).
// 複数のカーソルを追跡するツールで使う、従来のインスタンス別の状態を再公開する。
pub use state::{CursorRegistry, CursorState};
// Note: `state::CursorConfig` (the old runtime config) is intentionally not re-exported
// at this level to avoid conflicting with `cursor_overlay::CursorConfig` (the CLI/shared config).
// 従来の実行時設定 `state::CursorConfig` は、CLI と共通の設定
// `cursor_overlay::CursorConfig` と名前が衝突するため、ここでは再公開しない。
