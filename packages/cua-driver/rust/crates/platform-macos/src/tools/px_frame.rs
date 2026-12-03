//! The one place that turns window-local screenshot pixels into screen
//! coordinates for the pixel rungs (`click`, `double_click`, `right_click`,
//! `drag`, `scroll`).
//!
//! Issue #2237: each of those tools carried a byte-identical copy of this
//! translation, and every copy silently reinterpreted window-local pixels as
//! screen-absolute when `window_bounds_by_id` returned `None`. A dismissed
//! Open/Save panel's coordinates then landed on whatever was behind it — a
//! misclick reported as success. There is no safe fallback here: without the
//! window's origin there is nothing to add the local point to, so a missing or
//! stale window is a refusal.
//!
//! `click`、`double_click`、`right_click`、`drag`、`scroll` のピクセル操作用に、
//! ウィンドウ内のスクリーンショット座標を画面座標に変換する共通処理。
//!
//! issue #2237。もともとは各ツールが同じ変換コードを個別に持ち、`window_bounds_by_id` が
//! `None` を返すと、ウィンドウ内の座標を画面の絶対座標としてそのまま使っていた。
//! 「開く」「保存」パネルが閉じられると、その背後にあるものがクリックされても
//! 成功と報告されていた。ウィンドウの原点がなければローカル座標に加算できないので、
//! 安全に代用できる値はない。対象が見つからない場合や古い場合は拒否する。

// 【補足】このファイルの役割（読み方のガイド）:
// スクリーンショット上のピクセル座標（AI が画像を見て指定する座標）を、マウスイベントを送るための
// 画面座標（論理ポイント）に変換する共通処理。主な呼び出し元は resolve_or_refuse を使う click 系・drag・scroll の
// 各ツール、validate_capture_frame / error_structured を使う tools/get_window_state.rs と pip/mod.rs。
// 具体例: ウィンドウ原点 (100, 580)、Retina（scale=2.0）のとき、画像上の (60, 80) は
//   ローカル座標 (30, 40) ポイント → 画面座標 (130, 620) になる。
// 原点や倍率が確かめられない場合は「推測で変換して誤クリックする」より「拒否する」方を選ぶ設計。
use cua_driver_core::protocol::ToolResult;

use crate::windows::WindowBounds;

/// A window's screen origin plus the physical-pixels-per-logical-point scale
/// of its `screencapture` output.
///
/// 画面上のウィンドウ原点と、`screencapture` の
/// 出力における論理ポイントあたりの物理ピクセル数。
#[derive(Debug, Clone)]
pub struct WindowPxFrame {
    pub bounds: WindowBounds,
    /// Physical capture pixels per logical point (1.0 non-Retina, 2.0 Retina).
    ///
    /// 論理ポイントあたりのキャプチャ画像上の
    /// 物理ピクセル数。非 Retina は 1.0、Retina は 2.0。
    pub scale: f64,
}

impl WindowPxFrame {
    /// Window-local capture pixels → `(screen_x, screen_y, local_pt_x,
    /// local_pt_y)`. The local-point pair is what
    /// `CGEventSetWindowLocation` needs for background delivery.
    ///
    /// ウィンドウ内のキャプチャ画像のピクセル座標を `(screen_x, screen_y, local_pt_x, local_pt_y)` に
    /// 変換する。最後の2値はバックグラウンド配送に使う
    /// `CGEventSetWindowLocation` が必要とするローカル座標（ポイント単位）。
    pub fn to_screen(&self, cx: f64, cy: f64) -> (f64, f64, f64, f64) {
        let lx = cx / self.scale;
        let ly = cy / self.scale;
        (self.bounds.x + lx, self.bounds.y + ly, lx, ly)
    }
}

/// Why a window-local pixel action cannot be translated.
///
/// ウィンドウ内のピクセル操作の座標を変換できない理由。
#[derive(Debug, Clone, PartialEq)]
pub enum PxFrameError {
    /// WindowServer has no usable frame for this id: it was closed, the id is
    /// stale or fabricated, or the record carries degenerate `0×0` bounds
    /// (`windows.rs`'s missing-`kCGWindowBounds` default), which would make
    /// the window origin indistinguishable from the screen origin.
    ///
    /// WindowServer にこの ID の有効なフレームがない。ウィンドウが閉じた、ID が
    /// 古い／実在しない、または境界が `0×0`（`windows.rs` で `kCGWindowBounds` が
    /// 欠けている場合の既定値）である。この寸法ではウィンドウ原点と画面原点を区別できない。
    WindowNotFound { window_id: u32 },
    /// The current capture could not be obtained or decoded, so its pixel
    /// coordinate system cannot be proven against the WindowServer frame.
    ///
    /// 現在のキャプチャを取得またはデコードできず、その
    /// ピクセル座標系が WindowServer のフレームに対応するか確認できない。
    CaptureUnavailable { window_id: u32, reason: String },
    /// The capture dimensions are not a coherent 1×/2× representation of the
    /// requested WindowServer frame. Dispatching with this transform would
    /// recreate #2237's wrong-surface misclick.
    ///
    /// キャプチャ寸法が、要求された WindowServer のフレームを1倍または2倍した値として
    /// 整合しない。この座標変換で操作を送ると、#2237 のように別の画面を誤ってクリックする。
    FrameMismatch {
        window_id: u32,
        bounds_width: f64,
        bounds_height: f64,
        capture_width: u32,
        capture_height: u32,
        scale_x: f64,
        scale_y: f64,
    },
}

/// Validate that a raw window capture and its WindowServer bounds describe one
/// coordinate frame, returning the physical-pixels-per-point backing scale.
///
/// macOS window captures are 1× or 2×. Small rounding differences are allowed,
/// but arbitrary ratios are not: the original #2237 failure paired a parent
/// window screenshot with panel bounds and would otherwise look like a
/// plausible-but-wrong ~2.2× scale.
///
/// 生のウィンドウ画像と WindowServer の境界が同じ座標系を表していることを
/// 確認し、論理ポイントあたりの物理ピクセル数（バッキングスケール）を返す。
///
/// macOS のウィンドウ画像は1倍または2倍。小さな丸め誤差は許容するが、
/// 任意の比率は許容しない。#2237 では親ウィンドウの画像と子パネルの
/// 境界が組み合わされ、それらしく見える誤った約2.2倍の比率になっていた。
pub fn validate_capture_frame(
    window_id: u32,
    bounds: &WindowBounds,
    capture_px_w: u32,
    capture_px_h: u32,
) -> Result<f64, PxFrameError> {
    if bounds.width <= 0.0 || bounds.height <= 0.0 {
        return Err(PxFrameError::WindowNotFound { window_id });
    }
    // 【補足】判定手順: 横・縦それぞれの比率を求め、1.0 と 2.0 のうち近い方を候補にする。
    // 横と縦の比率差、および候補との差がどちらも 0.03 以内（丸め誤差の範囲）なら整合とみなす。
    // 例: 境界 500×500 に対して画像 1000×1000 → 2.0、250×250 → 0.5 なので不整合（FrameMismatch）。
    let scale_x = capture_px_w as f64 / bounds.width;
    let scale_y = capture_px_h as f64 / bounds.height;
    let nearest = if (scale_x - 1.0).abs() <= (scale_x - 2.0).abs() {
        1.0
    } else {
        2.0
    };
    let coherent = scale_x.is_finite()
        && scale_y.is_finite()
        && (scale_x - scale_y).abs() <= 0.03
        && (scale_x - nearest).abs() <= 0.03
        && (scale_y - nearest).abs() <= 0.03;
    if coherent {
        Ok(nearest)
    } else {
        Err(PxFrameError::FrameMismatch {
            window_id,
            bounds_width: bounds.width,
            bounds_height: bounds.height,
            capture_width: capture_px_w,
            capture_height: capture_px_h,
            scale_x,
            scale_y,
        })
    }
}

/// Resolve `window_id`'s screen origin and capture scale. Blocking: enumerates
/// CGWindowList and takes one window capture to measure the scale.
///
/// `window_id` の画面上の原点とキャプチャ倍率を求める。CGWindowList を
/// 列挙し、倍率を測るためにウィンドウ画像を1回取得する同期処理。
pub fn resolve_window_px_frame(window_id: u32) -> Result<WindowPxFrame, PxFrameError> {
    let bounds = crate::windows::window_bounds_by_id(window_id)
        .filter(|b| b.width > 0.0 && b.height > 0.0)
        .ok_or(PxFrameError::WindowNotFound { window_id })?;
    // A window-local point is meaningful only when the current capture proves
    // the same frame and scale. Never guess 1× on capture failure.
    // ウィンドウ内の点は、現在のキャプチャが同じフレームと倍率に対応すると
    // 確認できた場合にだけ意味を持つ。キャプチャに失敗しても 1 倍とは推定しない。
    let png = crate::capture::screenshot_window_bytes(window_id).map_err(|e| {
        PxFrameError::CaptureUnavailable {
            window_id,
            reason: e.to_string(),
        }
    })?;
    let (pw, ph) =
        crate::capture::png_dimensions(&png).map_err(|e| PxFrameError::CaptureUnavailable {
            window_id,
            reason: e.to_string(),
        })?;
    let scale = validate_capture_frame(window_id, &bounds, pw, ph)?;
    Ok(WindowPxFrame { bounds, scale })
}

/// The shared refusal for a pixel action whose window cannot be framed.
///
/// ピクセル操作で対象ウィンドウのフレームを特定できなかった場合に使う共通の拒否応答。
// 【補足】エラーメッセージには「次に何をすべきか」（list_windows → get_window_state で取り直す）を含める。
// AI エージェントがこのメッセージを読んで自律的に回復できるようにするため。
pub fn refusal(error: &PxFrameError) -> ToolResult {
    match error {
        PxFrameError::WindowNotFound { window_id } => ToolResult::error(format!(
            "window_id {window_id} has no live frame, so window-local pixels cannot be \
             translated to screen coordinates. Refusing to dispatch — treating them as \
             screen-absolute would act on whatever is behind the closed window. Call \
             list_windows for a current window_id, then re-snapshot with get_window_state."
        ))
        .with_structured(error_structured(error)),
        PxFrameError::CaptureUnavailable { window_id, reason } => ToolResult::error(format!(
            "window_id {window_id}'s current capture is unavailable ({reason}), so its \
                 pixel coordinate frame cannot be verified. Refusing to dispatch."
        ))
        .with_structured(error_structured(error)),
        PxFrameError::FrameMismatch {
            window_id,
            bounds_width,
            bounds_height,
            capture_width,
            capture_height,
            scale_x,
            scale_y,
        } => ToolResult::error(format!(
            "window_id {window_id}'s capture is {capture_width}x{capture_height}, but its \
             WindowServer bounds are {bounds_width:.2}x{bounds_height:.2} points \
             (scale_x={scale_x:.4}, scale_y={scale_y:.4}). These are not one coherent \
             1x/2x frame. Refusing to dispatch."
        ))
        .with_structured(error_structured(error)),
    }
}

/// Structured form shared by action refusals and a successful state snapshot
/// whose optional screenshot could not be proven. The latter must keep its AX
/// payload rather than turning a capture problem into a total perception
/// failure.
///
/// 操作の拒否応答と、状態を取得できても任意のスクリーンショットを
/// 検証できなかった場合の応答で共用する構造化形式。後者では、
/// キャプチャだけの問題で状態全体を失わないよう、AX の結果を保持する。
pub fn error_structured(error: &PxFrameError) -> serde_json::Value {
    match error {
        PxFrameError::WindowNotFound { window_id } => serde_json::json!({
            "code": "px_window_not_found",
            "window_id": window_id,
            "suggestion": "refusing to interpret window-local pixels as screen-absolute; \
                           call list_windows for a current window_id"
        }),
        PxFrameError::CaptureUnavailable { window_id, reason } => serde_json::json!({
            "code": "px_capture_unavailable",
            "window_id": window_id,
            "reason": reason,
            "suggestion": "re-snapshot the window after capture permission/state recovers"
        }),
        PxFrameError::FrameMismatch {
            window_id,
            bounds_width,
            bounds_height,
            capture_width,
            capture_height,
            scale_x,
            scale_y,
        } => serde_json::json!({
            "code": "px_frame_mismatch",
            "window_id": window_id,
            "window_bounds": {
                "width": bounds_width,
                "height": bounds_height
            },
            "capture_size": {
                "width": capture_width,
                "height": capture_height
            },
            "scale_x": scale_x,
            "scale_y": scale_y,
            "suggestion": "re-list and re-snapshot the exact window; do not reuse coordinates \
                           from a different surface"
        }),
    }
}

/// Resolve the frame off the async path, mapping both the task error and the
/// refusal onto a `ToolResult` the caller can return directly.
///
/// 非同期処理の外でフレームを解決する。タスク自体のエラーも操作を
/// 拒否する結果も、呼び出し元がそのまま返せる `ToolResult` に変換する。
// 【補足】ウィンドウ列挙と画像取得はブロッキング処理なので spawn_blocking で別スレッドに逃がす。
// 戻り値 Err の ToolResult は、呼び出し側のツールが `return` でそのまま MCP クライアントへ返せる形になっている。
pub async fn resolve_or_refuse(window_id: u32) -> Result<WindowPxFrame, ToolResult> {
    match tokio::task::spawn_blocking(move || resolve_window_px_frame(window_id)).await {
        Ok(Ok(frame)) => Ok(frame),
        Ok(Err(e)) => Err(refusal(&e)),
        Err(e) => Err(ToolResult::error(format!(
            "window frame lookup for window_id {window_id} failed: {e}. Not dispatching."
        ))),
    }
}

#[cfg(test)]
mod tests {
    // 【補足】テスト: 座標変換の計算、キャプチャ倍率の判定（1x/2x/不整合/0 除算回避）、
    // および #2237 の再発防止（ウィンドウが無いときは拒否すること）を検証する。
    use super::*;

    // 【補足】テスト用のウィンドウフレーム（原点 (100, 580)、500×500 ポイント）を作るヘルパー。
    fn frame(scale: f64) -> WindowPxFrame {
        WindowPxFrame {
            bounds: WindowBounds {
                x: 100.0,
                y: 580.0,
                width: 500.0,
                height: 500.0,
            },
            scale,
        }
    }

    // 【補足】等倍（非 Retina）では画像座標がそのままローカル座標になり、原点を足すと画面座標になることを確認。
    #[test]
    fn resolves_1x_window_local_to_screen() {
        let (sx, sy, lx, ly) = frame(1.0).to_screen(30.0, 40.0);
        assert_eq!((sx, sy), (130.0, 620.0));
        assert_eq!((lx, ly), (30.0, 40.0));
    }

    #[test]
    fn resolves_2x_retina_scale() {
        // A point 60 capture px in is 30 pt in.
        // キャプチャ画像で端から60ピクセルの点は、論理座標では端から30ポイント。
        let (sx, sy, lx, ly) = frame(2.0).to_screen(60.0, 80.0);
        assert_eq!((sx, sy), (130.0, 620.0));
        assert_eq!((lx, ly), (30.0, 40.0));
    }

    // 【補足】境界の 2 倍の寸法の画像なら倍率 2.0（Retina）と判定されることを確認。
    #[test]
    fn backing_scale_detects_retina_capture() {
        let b = frame(1.0).bounds;
        assert_eq!(validate_capture_frame(11, &b, 1000, 1000).unwrap(), 2.0);
    }

    // 【補足】境界と同じ寸法の画像なら倍率 1.0 と判定されることを確認。
    #[test]
    fn backing_scale_is_one_for_point_sized_capture() {
        let b = frame(1.0).bounds;
        assert_eq!(validate_capture_frame(11, &b, 500, 500).unwrap(), 1.0);
    }

    #[test]
    fn backing_scale_never_divides_by_zero_bounds() {
        // windows.rs defaults absent kCGWindowBounds to 0×0.
        // windows.rs は kCGWindowBounds がない場合に 0×0 を返す。
        let mut b = frame(1.0).bounds;
        b.width = 0.0;
        assert_eq!(
            validate_capture_frame(11, &b, 1000, 1000),
            Err(PxFrameError::WindowNotFound { window_id: 11 })
        );
    }

    // 【補足】境界より小さい画像（倍率 0.5）は 1x/2x のどちらでもないので不整合として拒否されることを確認。
    #[test]
    fn capture_narrower_than_bounds_is_a_mismatch() {
        let b = frame(1.0).bounds;
        assert!(matches!(
            validate_capture_frame(11, &b, 250, 250),
            Err(PxFrameError::FrameMismatch { .. })
        ));
    }

    // 【補足】#2237 の実例: 親ウィンドウの画像（1920×960）とパネルの境界（880×448）を組み合わせると
    // 約 2.18 倍という「それらしいが誤った」比率になる。これを 2x と丸めずに不整合として拒否することを確認。
    #[test]
    fn parent_capture_cannot_masquerade_as_a_panel_scale() {
        let bounds = WindowBounds {
            x: 72.0,
            y: 88.0,
            width: 880.0,
            height: 448.0,
        };
        assert!(matches!(
            validate_capture_frame(55, &bounds, 1920, 960),
            Err(PxFrameError::FrameMismatch { .. })
        ));
    }

    /// Locks the exact regression: a stale window_id used to fall through to
    /// "treat x,y as screen coordinates".
    ///
    /// 古い window_id を指定した際に x,y が画面座標として
    /// 扱われてしまった不具合の再発を検出する。
    #[test]
    fn missing_window_refuses_instead_of_treating_local_as_screen_px() {
        let refused = refusal(&PxFrameError::WindowNotFound { window_id: 67340 });
        assert_eq!(refused.is_error, Some(true));
        let structured = refused.structured_content.expect("structured refusal");
        assert_eq!(structured["code"], "px_window_not_found");
        assert_eq!(structured["window_id"], 67340);
        assert!(
            structured["suggestion"]
                .as_str()
                .unwrap()
                .contains("list_windows"),
            "the refusal must name the retry path"
        );
    }
}
