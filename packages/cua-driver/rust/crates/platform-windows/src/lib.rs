//! Windows platform backend for cua-driver-rs.
//!
//! Background automation on Windows via:
//! - UI Automation (UIA / MSAA) for accessibility tree walking
//! - PostMessage(WM_LBUTTONDOWN/WM_LBUTTONUP) for background mouse injection
//! - PostMessage(WM_CHAR / WM_KEYDOWN/UP) for keyboard events
//! - Win32 EnumWindows / CreateToolhelp32Snapshot for enumeration
//! - PrintWindow / GDI BitBlt for screenshots
//!
//! ## Provenance
//!
//! The Windows accessibility-tree walk, app/window enumeration, UIA
//! InvokePattern click, and ValuePattern set-value all derive from prior art in
//! Interface-Agent (github.com/francedot/Interface-Agent, packages/windows, 2024).
//! trope-cua (MIT, github.com/voctory/trope-cua) was a useful cross-reference for
//! some of the details during this Rust implementation — thanks to Victor Vannara
//! for that work.
//!
//! cua-driver-rs の Windows 用バックエンド。
//!
//! Windows でバックグラウンド操作を提供するため、以下の API を使う。
//! - アクセシビリティツリーの走査には UI Automation（UIA／MSAA）を使う。
//! - バックグラウンドのマウス入力には PostMessage(WM_LBUTTONDOWN/WM_LBUTTONUP) を使う。
//! - キーボードイベントには PostMessage(WM_CHAR / WM_KEYDOWN/UP) を使う。
//! - プロセスやウィンドウの列挙には Win32 の EnumWindows と CreateToolhelp32Snapshot を使う。
//! - スクリーンショットには PrintWindow と GDI の BitBlt を使う。
//!
//! ## 実装の出典
//!
//! Windows のアクセシビリティツリー走査、アプリ・ウィンドウの列挙、
//! UIA の InvokePattern によるクリックと ValuePattern による値の設定は、
//! Interface-Agent の先行実装（github.com/francedot/Interface-Agent、
//! packages/windows、2024 年）をもとにしている。また、この Rust 実装の
//! 細部を照合する際には Victor Vannara による trope-cua（MIT、
//! github.com/voctory/trope-cua）を参考にした。ここに謝意を記す。

// 【補足】このファイルの役割: platform-windows クレート（Rust のライブラリ単位。Java の
// モジュール/JAR に近い）のルート。サブモジュールを宣言し、ツール登録の入口となる
// register_tools*() を公開する。主な呼び出し元は crates/cua-driver-sdk/src/runtime.rs の
// `platform_windows::register_tools_with_cursor_and_provider(...)`。
// `#[cfg(target_os = "windows")]` が付いたモジュールは Windows でのみコンパイルされる
// （Java にはない条件付きコンパイル）。付いていない lparam・virtualdesk・keycodes は
// 純粋な計算なので、macOS/Linux の CI でも単体テストを実行できるようにしてある。

use cua_driver_core::tool::ToolRegistry;

pub mod diagnostics;
pub mod health_report;
pub mod overlay;
pub mod pip;
pub mod recording_hooks;
pub mod terminal;
pub mod tools;

// Cross-platform: pure math for MOUSEEVENTF_VIRTUALDESK absolute-coord
// normalization. Lives outside the Windows-only `input` module so its
// unit tests run on any host (no Win32 runtime needed) — see issue #1979,
// where the multi-monitor normalization bug was diagnosable by pure math.
// プラットフォーム共通の、MOUSEEVENTF_VIRTUALDESK の絶対座標を正規化する
// 純粋な計算。Win32 ランタイムがなくても単体テストを動かせるよう、
// Windows 専用の `input` モジュールの外に置く。複数モニターの
// 正規化不具合が計算だけで診断できた事例は issue #1979 を参照。
pub mod virtualdesk;

#[cfg(any(target_os = "windows", test))]
mod keycodes;

// Cross-platform: pure math for packing `(x, y)` into the `LPARAM` payload
// every `WM_MOUSE*` / `WM_*BUTTON*` message carries. Lives outside the
// Windows-only `input` module for the same reason as `virtualdesk` — the
// receiver-side `GET_X_LPARAM` sign-extension contract is a pure-math
// property we want to pin with cross-platform unit tests (the #1979 audit
// pass that lives in this commit).
// `(x, y)` を各 `WM_MOUSE*`／`WM_*BUTTON*` メッセージの `LPARAM` に
// パックする、OS に依存しない計算。`virtualdesk` と
// 同じ理由で Windows 専用の `input` モジュールの
// 外に置く。受信側 `GET_X_LPARAM` の符号拡張の
// 契約は数学的な性質なので、各 OS の単体テストで
// 固定する（このコミットの #1979 に関する調査）。
pub mod lparam;

#[cfg(target_os = "windows")]
pub mod win32;

#[cfg(target_os = "windows")]
pub mod browser_platform;

#[cfg(target_os = "windows")]
mod browser_consent_ui;
#[cfg(target_os = "windows")]
mod browser_setup_ui;

#[cfg(target_os = "windows")]
pub mod uia;

#[cfg(target_os = "windows")]
pub mod msaa;

#[cfg(target_os = "windows")]
pub mod input;

#[cfg(target_os = "windows")]
pub mod capture;
#[cfg(target_os = "windows")]
mod clipboard;

#[cfg(target_os = "windows")]
pub mod wgc;

#[cfg(target_os = "windows")]
pub mod launch_uwp;

#[cfg(target_os = "windows")]
pub(crate) mod uia_worker;

// 【補足】カーソルオーバーレイなし・互換モードなしで、標準のツール一式を登録して返す。
pub fn register_tools() -> ToolRegistry {
    tools::build_registry(false)
}

/// `compat=true` enables Claude Code computer-use compatibility mode:
/// the regular `screenshot` tool is replaced by a window-scoped variant
/// (pid + window_id required, JPEG @ 85%, text note pointing at pixel
/// tools). See `tools::impl_::ScreenshotCompatTool`.
///
/// `compat=true` で Claude Code のコンピューター操作互換モードを
/// 有効にし、通常の `screenshot` をウィンドウ単位のツールに置き換える。
/// pid と window_id が必須で、品質 85% の JPEG と、ピクセル操作ツールの
/// 案内を返す。`tools::impl_::ScreenshotCompatTool` を参照。
pub fn register_tools_with_cursor(cfg: cursor_overlay::CursorConfig, compat: bool) -> ToolRegistry {
    register_tools_with_cursor_and_provider(None, cfg, compat)
}

// 【補足】実質的な登録処理の本体。
// 1. カーソル設定が有効なら、エージェントの操作位置を画面に描く overlay を初期化し、
//    専用スレッドでウィンドウのメッセージループを開始する（overlay.rs の init / run_on_thread）。
// 2. 保護対象アプリへの操作に利用者の同意を求める provider（None なら同意 UI なし）を渡して、
//    tools::build_registry_with_provider() でツールの登録表（ToolRegistry）を作る。
// `Option<Arc<dyn Trait>>` は「スレッド間で共有できる、トレイト（Java のインターフェース）実装への
// 参照カウント付きポインタ。省略可」という意味。
pub fn register_tools_with_cursor_and_provider(
    provider: Option<std::sync::Arc<dyn cua_driver_core::consent::ProtectedConsentProvider>>,
    cfg: cursor_overlay::CursorConfig,
    compat: bool,
) -> ToolRegistry {
    if cfg.enabled {
        overlay::init(cfg.clone());
        overlay::run_on_thread();
    }
    tools::build_registry_with_provider(compat, provider)
}

#[cfg(any(windows, test))]
mod browser_launch_token;
#[cfg(windows)]
mod browser_standard_user;
#[cfg(windows)]
pub mod standard_user_launch;
