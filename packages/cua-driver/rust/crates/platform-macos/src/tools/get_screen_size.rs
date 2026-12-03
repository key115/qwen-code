use async_trait::async_trait;
use cua_driver_contract::GetScreenSizeInput;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
    tool_args::parse_typed_input,
};
use serde_json::Value;

// 【補足】このファイルの役割: MCP ツール `get_screen_size` の macOS 実装と、メインディスプレイの
// 寸法/倍率を求める共通関数 main_screen_size()・get_backing_scale() を提供する。
// 「ポイント」は論理座標（クリック座標に使う単位）、「ピクセル」は実画素で、Retina では 1pt = 2px。
// main_screen_size() は get_desktop_state.rs からも使われる（use super::get_screen_size::main_screen_size）。
pub struct GetScreenSizeTool;

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        // Matches `GetScreenSizeTool.swift` description verbatim.
        // `GetScreenSizeTool.swift` の説明文と一字一句同じ。
        name: "get_screen_size".into(),
        description: "Return the logical size of the main display in points plus its backing \
            scale factor. Agents click in points; Retina displays have scale_factor 2.0. \
            Requires no TCC permissions."
            .into(),
        input_schema: serde_json::json!({"type":"object","properties":{
            "session": cua_driver_core::tool_schema::session_schema()
        },"additionalProperties":false}),
        read_only: true,
        destructive: false,
        idempotent: true,
        open_world: false,
    })
}

#[async_trait]
impl Tool for GetScreenSizeTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        if let Err(result) = parse_typed_input::<GetScreenSizeInput>("get_screen_size", args) {
            return result;
        }
        match main_screen_size() {
            Some((w, h, scale)) => {
                // Matches Swift text format 1:1.
                // テキスト形式は Swift と完全に一致する。
                ToolResult::text(format!("✅ Main display: {w}x{h} points @ {scale}x"))
                    .with_structured(serde_json::json!({
                        "width": w, "height": h, "scale_factor": scale,
                    }))
            }
            None => ToolResult::error("No main display detected."),
        }
    }
}

/// Returns `(width_points, height_points, backing_scale_factor)` from
/// CoreGraphics — safe to call from any thread (no AppKit main-thread requirement).
///
/// The previous NSScreen-based implementation required `MainThreadMarker::new()`
/// which always returns `None` on async tokio threads, causing the tool to
/// return an error even when a display is attached.
///
/// CoreGraphics から `(width_points, height_points, backing_scale_factor)` を
/// 返す。どのスレッドからでも安全に呼べる（AppKit のメインスレッドは不要）。
///
/// 以前の NSScreen を使う実装では `MainThreadMarker::new()` が
/// 必要だったが、非同期の tokio スレッドでは常に `None` が返った。
/// このためディスプレイが接続されていてもツールがエラーを返していた。
pub(crate) fn main_screen_size() -> Option<(i64, i64, f64)> {
    use core_graphics::display::{CGDisplayBounds, CGMainDisplayID};

    // SAFETY: CGMainDisplayID / CGDisplayBounds are thread-safe CG APIs.
    // CGMainDisplayID と CGDisplayBounds はスレッドセーフな CG API である。
    let display_id = unsafe { CGMainDisplayID() };
    if display_id == 0 {
        return None;
    }
    let bounds = unsafe { CGDisplayBounds(display_id) };
    let w = bounds.size.width as i64;
    let h = bounds.size.height as i64;
    if w == 0 || h == 0 {
        return None;
    }

    let scale = get_backing_scale(display_id);
    Some((w, h, scale))
}

/// Return the current display mode's backing-pixel to point ratio.
///
/// 現在のディスプレイモードの、1ポイント当たりの実ピクセル数を返す。
pub(crate) fn get_backing_scale(display_id: u32) -> f64 {
    use core_graphics::display::CGDisplay;

    let Some(mode) = CGDisplay::new(display_id).display_mode() else {
        return 1.0;
    };
    backing_scale_from_widths(mode.width(), mode.pixel_width())
}

// 【補足】ピクセル幅 ÷ ポイント幅で倍率を求める純粋関数（テストしやすいよう分離）。
// 例: 1920pt / 3840px → 2.0、1920pt / 2880px → 1.5。どちらかが 0 なら安全側の 1.0 を返す。
fn backing_scale_from_widths(point_width: u64, pixel_width: u64) -> f64 {
    if point_width == 0 || pixel_width == 0 {
        return 1.0;
    }
    let ratio = pixel_width as f64 / point_width as f64;
    // Round to nearest 0.5 to avoid floating point noise.
    // 浮動小数点演算の誤差を避けるため、最も近い 0.5 刻みの値に丸める。
    (ratio * 2.0).round() / 2.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use core_graphics::display::CGDisplay;

    // 【補足】実機の Retina ディスプレイで get_backing_scale() が現在の表示モードと一致するかを確かめる。
    // ディスプレイが必要なので通常は #[ignore] でスキップされ、明示的に実行したときだけ走る。
    #[test]
    #[ignore = "requires an attached macOS display; run explicitly on a native Retina host"]
    fn main_display_scale_matches_current_mode() {
        let display = CGDisplay::main();
        let mode = display
            .display_mode()
            .expect("main display should expose its current mode");
        let point_width = mode.width();
        let pixel_width = mode.pixel_width();
        assert!(point_width > 0, "display mode should have a point width");
        assert!(pixel_width > 0, "display mode should have a pixel width");
        assert!(
            pixel_width > point_width,
            "native Retina validation requires more backing pixels than points; got {pixel_width}px for {point_width}pt"
        );

        let expected = ((pixel_width as f64 / point_width as f64) * 2.0).round() / 2.0;
        let actual = get_backing_scale(display.id);

        assert_eq!(
            actual, expected,
            "backing scale should use the current mode's pixel and point widths"
        );
    }

    // 【補足】倍率計算の丸め（0.5 刻み）と、幅 0 のときの 1.0 フォールバックを検証する。
    #[test]
    fn display_mode_widths_preserve_rounding_and_fallbacks() {
        assert_eq!(backing_scale_from_widths(1920, 3840), 2.0);
        assert_eq!(backing_scale_from_widths(1920, 2880), 1.5);
        assert_eq!(backing_scale_from_widths(0, 3840), 1.0);
        assert_eq!(backing_scale_from_widths(1920, 0), 1.0);
    }
}
