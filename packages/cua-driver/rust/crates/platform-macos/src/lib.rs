//! macOS platform backend for cua-driver-rs.
//!
//! Provides background automation on macOS via:
//! - Accessibility (AX) API for UI tree walking and element interaction
//! - CGEvent / SkyLight SPI for background mouse and keyboard injection
//! - NSRunningApplication / NSWorkspace for app enumeration and lifecycle
//! - CGWindow / ScreenCaptureKit for window enumeration and screenshots
//!
//! cua-driver-rs の macOS 用バックエンド。
//!
//! macOS でバックグラウンド操作を提供するため、以下の API を使う。
//! - UI ツリーの走査と要素の操作にはアクセシビリティ（AX）API を使う。
//! - バックグラウンドでのマウス・キーボード入力には CGEvent と SkyLight SPI を使う。
//! - アプリの列挙とライフサイクル管理には NSRunningApplication と NSWorkspace を使う。
//! - ウィンドウの列挙とスクリーンショットには CGWindow と ScreenCaptureKit を使う。

#[cfg(target_os = "macos")]
pub mod apps;
#[cfg(target_os = "macos")]
pub mod ax;
#[cfg(target_os = "macos")]
mod background_mutation;
#[cfg(target_os = "macos")]
pub mod browser;
#[cfg(target_os = "macos")]
pub mod capture;
#[cfg(target_os = "macos")]
pub mod cursor;
#[cfg(target_os = "macos")]
pub mod focus_guard;
#[cfg(target_os = "macos")]
pub mod focus_steal;
#[cfg(target_os = "macos")]
pub mod input;
#[cfg(target_os = "macos")]
pub mod key_focus_guard;
#[cfg(target_os = "macos")]
pub mod permissions;
#[cfg(target_os = "macos")]
pub mod pip;
#[cfg(target_os = "macos")]
pub mod recording_hooks;
#[cfg(target_os = "macos")]
pub mod session;
#[cfg(target_os = "macos")]
pub mod terminal;
#[cfg(target_os = "macos")]
pub mod tools;
#[cfg(target_os = "macos")]
pub mod video_sckit;
#[cfg(target_os = "macos")]
pub mod window_change_detector;
#[cfg(target_os = "macos")]
pub mod windows;

use cua_driver_core::tool::ToolRegistry;

/// Register all macOS tools.  For programs that don't restructure `main`
/// (e.g. test harnesses), the overlay is skipped.
///
/// macOS のすべてのツールを登録する。テストハーネスなど `main` の
/// 構造を変更しないプログラムでは、オーバーレイを省略する。
pub fn register_tools() -> ToolRegistry {
    register_tools_with_compat(false)
}

/// Same as `register_tools` but lets the caller pick the Claude Code
/// computer-use compat mode. `compat=true` swaps the regular `screenshot`
/// tool for the window-scoped variant (pid + window_id required,
/// JPEG @ 85%, text note pointing at pixel tools).
///
/// `register_tools` と同じ登録処理で、呼び出し元が Claude Code の
/// コンピューター操作互換モードを選べる。`compat=true` のときは
/// 通常の `screenshot` をウィンドウ単位のツールに置き換える。pid と window_id が
/// 必須で、品質 85% の JPEG と、ピクセル操作ツールの案内を返す。
pub fn register_tools_with_compat(compat: bool) -> ToolRegistry {
    #[cfg(target_os = "macos")]
    {
        let mut r = ToolRegistry::new();
        tools::register_all(&mut r, compat, false, false, None);
        r
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = compat;
        ToolRegistry::new()
    }
}

/// Register all macOS tools and initialise the cursor overlay channel.
///
/// After calling this, `main()` must call
/// `platform_macos::cursor::overlay::run_on_main_thread()` on the OS
/// main thread to actually display the overlay.
///
/// `compat=true` enables Claude Code computer-use compatibility mode:
/// the regular `screenshot` tool is replaced by a window-scoped variant
/// (pid + window_id required, JPEG @ 85%, text note pointing at pixel
/// tools). See `tools::screenshot_compat`.
///
/// macOS の全ツールを登録し、カーソルオーバーレイ用のチャネルを初期化する。
///
/// オーバーレイを実際に表示するには、この関数の
/// 後で `main()` が OS のメインスレッドから
/// `platform_macos::cursor::overlay::run_on_main_thread()` を呼ぶ必要がある。
///
/// `compat=true` は Claude Code のコンピューター操作互換モードを
/// 有効にし、通常の `screenshot` をウィンドウ単位のツールに
/// 置き換える。pid と window_id が必須で、品質 85% の JPEG と、
/// ピクセル操作ツールの案内を返す。`tools::screenshot_compat` を参照。
pub fn register_tools_with_cursor(
    cfg: cursor_overlay::CursorConfig,
    compat: bool,
    host_owns_permission_ux: bool,
    host_bundle_id: Option<String>,
) -> ToolRegistry {
    register_tools_with_cursor_and_provider(
        None,
        cfg,
        compat,
        host_owns_permission_ux,
        host_bundle_id,
    )
}

/// Register all macOS tools with a constructor-installed protected host.
///
/// This is used by the canonical SDK runtime. The original public constructor
/// remains unchanged for callers that do not host protected consent.
///
/// コンストラクターで設定した保護対象ホストを使い、macOS の全ツールを登録する。
///
/// 標準の SDK ランタイムが使う。保護された同意処理をホストしない
/// 利用側には、元の公開コンストラクターを引き続き提供する。
pub fn register_tools_with_cursor_and_provider(
    provider: Option<std::sync::Arc<dyn cua_driver_core::consent::ProtectedConsentProvider>>,
    cfg: cursor_overlay::CursorConfig,
    compat: bool,
    host_owns_permission_ux: bool,
    host_bundle_id: Option<String>,
) -> ToolRegistry {
    #[cfg(target_os = "macos")]
    {
        let mut cursor_overlay_available =
            cursor_overlay_facility_available(cfg.enabled, session::has_graphic_access());
        if cursor_overlay_available {
            cursor::overlay::init(cfg);
            cursor_overlay_available =
                cursor::overlay::is_started() || cursor::overlay::start_on_main_thread().is_ok();
        }
        let mut r = ToolRegistry::new_with_protected_consent_provider(provider);
        tools::register_all(
            &mut r,
            compat,
            cursor_overlay_available,
            host_owns_permission_ux,
            host_bundle_id,
        );
        r
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = cfg;
        let _ = compat;
        let _ = host_owns_permission_ux;
        let _ = host_bundle_id;
        let _ = provider;
        ToolRegistry::new()
    }
}

#[cfg(target_os = "macos")]
fn cursor_overlay_facility_available(enabled: bool, graphic_access: bool) -> bool {
    enabled && graphic_access
}

#[cfg(all(test, target_os = "macos"))]
mod cursor_overlay_host_tests {
    use super::cursor_overlay_facility_available;

    #[test]
    fn overlay_requires_both_host_enablement_and_graphic_session_access() {
        assert!(cursor_overlay_facility_available(true, true));
        assert!(!cursor_overlay_facility_available(false, true));
        assert!(!cursor_overlay_facility_available(true, false));
        assert!(!cursor_overlay_facility_available(false, false));
    }
}

pub mod apple_events;

pub mod document_edit;
