//! drag tool — matches the Swift reference DragTool.swift.
//!
//! Press-drag-release gesture: mouseDown at (from_x, from_y), N interpolated
//! mouseDragged events along the path, mouseUp at (to_x, to_y).
//!
//! All coordinates are in window-local screenshot pixels (same space as
//! `get_window_state` returns). `from_zoom=true` translates from the most
//! recent zoom crop context, same as click/double_click.
//!
//! drag ツール。Swift の参照実装 DragTool.swift に対応する。
//!
//! ボタンを押してドラッグし、離すジェスチャー。(from_x, from_y) で mouseDown、
//! 経路上の補間点で N 回の mouseDragged、(to_x, to_y) で mouseUp を送る。
//!
//! 座標はすべてウィンドウ内のスクリーンショットのピクセル値で、
//! `get_window_state` の戻り値と同じ座標系。`from_zoom=true` の場合
//! は click や double_click と同様に、直近に拡大表示した切り抜き領域から変換する。

// 【補足】このファイルの役割: MCP ツール `drag` の macOS 実装。登録は tools/mod.rs。
// 範囲選択・ドラッグ＆ドロップ・スライダー操作などに使う。経路は 2 つ:
//   1. scope="desktop"（pid/window_id なし）: get_desktop_state の画面全体スクリーンショット座標で、
//      グローバル HID（実際のマウス操作と同じイベント）としてドラッグする。
//   2. ウィンドウ指定: ウィンドウ内スクリーンショット座標を画面座標に変換してドラッグする。
//      macOS ではバックグラウンド（最前面にしない）ドラッグは非対応で、delivery_mode=foreground が必須。
// ドラッグ中はエージェントカーソル（オーバーレイ）を押下状態にして軌跡に追従させる。

use async_trait::async_trait;
use cua_driver_contract::{ClickButton, DragInput};
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
    tool_args::parse_typed_projection,
};
use serde_json::Value;
use std::sync::Arc;

use super::ToolState;
use crate::apps;
use crate::focus_guard;
use crate::input::mouse::DragButton;
use crate::window_change_detector::WindowChangeDetector;

pub struct DragTool {
    pub state: Arc<ToolState>,
}

impl DragTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

// 【補足】フォアグラウンドドラッグ開始前の安全確認。グローバル HID のイベントは「その座標に見えている
// ウィンドウ」に届くため、別ウィンドウが上に重なっていると誤った相手をドラッグしてしまう。手順:
//   1. 対象ウィンドウを前面に出す（raise_exact_ax_window）。
//   2. 最大 900ms の間 20ms 間隔で、開始座標 (x, y) にある AX 要素が対象 pid・対象 window_id のものか、
//      かつ最前面プロセスが対象かを調べる。
//   3. その状態が 100ms 連続で安定したら OK。期限切れなら入力を一切送らずエラーにする。
// AX の問い合わせはタイムアウト 0.1 秒に設定し、応答しないアプリで固まらないようにしている。
// CFRelease は Core Foundation オブジェクトの手動解放（Rust の所有権管理外なので明示的に呼ぶ）。
fn prepare_foreground_drag(pid: i32, window_id: u32, x: f64, y: f64) -> anyhow::Result<()> {
    use crate::ax::bindings::*;
    use core_foundation::base::{CFRelease, CFTypeRef};
    use std::time::{Duration, Instant};

    // An app can be frontmost and AX-focused while its window stays occluded.
    // Global HID needs the exact window raised and the starting point verified.
    // アプリが最前面で AX フォーカスを持っていても、対象ウィンドウが隠れている場合がある。
    // グローバル HID を使うには、そのウィンドウを前面に出し、開始位置を確認する必要がある。
    super::bring_to_front::raise_exact_ax_window(pid, window_id);
    let system = unsafe { AXUIElementCreateSystemWide() };
    if system.is_null() {
        anyhow::bail!("could not verify the foreground drag target");
    }
    unsafe { AXUIElementSetMessagingTimeout(system, 0.1) };
    let deadline = Instant::now() + Duration::from_millis(900);
    let mut stable_since = None;
    let ready = loop {
        let mut hit = std::ptr::null_mut();
        let mut owner = 0;
        let matches = unsafe {
            let status = AXUIElementCopyElementAtPosition(system, x as f32, y as f32, &mut hit);
            let matches = status == kAXErrorSuccess
                && !hit.is_null()
                && AXUIElementGetPid(hit, &mut owner) == kAXErrorSuccess
                && owner == pid
                && crate::ax::exact_target::element_window_id(hit) == Some(window_id);
            if !hit.is_null() {
                CFRelease(hit as CFTypeRef);
            }
            matches
        } && crate::input::skylight::front_process_matches(pid, window_id)
            == Some(true);
        let now = Instant::now();
        if matches {
            let since = stable_since.get_or_insert(now);
            if now.duration_since(*since) >= Duration::from_millis(100) {
                break true;
            }
        } else {
            stable_since = None;
        }
        if now >= deadline {
            break false;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    unsafe { CFRelease(system as CFTypeRef) };
    if !ready {
        anyhow::bail!("foreground drag start did not belong to the exact target window; no mouse input was sent");
    }
    Ok(())
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "drag".into(),
        description:
            "Press-drag-release gesture from (from_x, from_y) to (to_x, to_y) in \
             window-local screenshot pixels — the same space get_window_state returns. \
             Top-left origin of the target's window.\n\n\
             Use for: marquee/lasso selection, drag-and-drop, resizing via a handle, \
             scrubbing a slider, repositioning a panel.\n\n\
             `duration_ms` (default 500) is the wall-clock budget for the path between \
             mouse-down and mouse-up; `steps` (default 20) is the number of intermediate \
             mouseDragged events linearly interpolated along the path. Increase both for \
             slower, more human drags; decrease for snap gestures.\n\n\
             `modifier` keys (cmd/shift/option/ctrl) are held across the entire gesture.\n\n\
             When `from_zoom` is true, coordinates are in the last zoom image for this \
             pid; the driver maps them back to window coordinates before dispatching."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            "required": ["from_x", "from_y", "to_x", "to_y"],
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "pid": { "type": "integer", "description": "Target process ID." },
                "app_context": { "type": "boolean", "description": "Let the app workflow choose the supported native drag route before dispatch." },
                "window_id": {
                    "type": "integer",
                    "description": "CGWindowID for the window the pixel coordinates were measured against. Optional only when pid owns exactly one eligible top-level window; otherwise the action refuses with ambiguous_window_target."
                },
                "from_x": { "type": "number", "description": "Drag-start X in window-local screenshot pixels. Top-left origin." },
                "from_y": { "type": "number", "description": "Drag-start Y in window-local screenshot pixels. Top-left origin." },
                "to_x": { "type": "number", "description": "Drag-end X in window-local screenshot pixels." },
                "to_y": { "type": "number", "description": "Drag-end Y in window-local screenshot pixels." },
                "duration_ms": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 10000,
                    "description": "Wall-clock duration of the drag path between mouseDown and mouseUp. Default: 500."
                },
                "steps": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 200,
                    "description": "Number of intermediate mouseDragged events linearly interpolated along the path. Default: 20."
                },
                "modifier": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Modifier keys held across the entire gesture: cmd/shift/option/ctrl."
                },
                "button": {
                    "type": "string",
                    "enum": ["left", "right", "middle"],
                    "description": "Mouse button used for the drag. Default: left."
                },
                "from_zoom": {
                    "type": "boolean",
                    "description": "When true, coordinates are in the last zoom image for this pid; driver maps back to window coordinates."
                },
                "scope": { "type": "string", "enum": ["window", "desktop"], "default": "window", "description": "Use desktop with no pid/window_id for native get_desktop_state screenshot coordinates." },
                "delivery_mode": cua_driver_core::tool_schema::delivery_mode_schema()
            },
            "additionalProperties": false
        }),
        read_only:   false,
        destructive: true,
        idempotent:  false,
        open_world:  true,
    })
}

#[async_trait]
impl Tool for DragTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        // 【補足】デスクトップ経路: 型付き入力（DragInput）として検証し、スクリーンショット座標を画面座標に変換。
        // 既定値の補完と範囲の丸め（duration_ms は最大 10 秒、steps は 1〜200）を行ってからドラッグする。
        // ドラッグ前後で SetPressed(true/false) を送り、オーバーレイのカーソルを「押下中」の見た目にする。
        // 成功時のみレジストリにカーソルの最終位置（終点）を記録する。
        let cursor_key = super::cursor_tools::resolve_cursor_key(&args);
        if args.opt_str("scope").as_deref() == Some("desktop")
            && args.get("pid").is_none()
            && args.get("window_id").is_none()
        {
            let input = match parse_typed_projection::<DragInput>("drag", &args) {
                Ok(input) => input,
                Err(result) => return result,
            };
            let (from_x, from_y, to_x, to_y) = (input.from_x, input.from_y, input.to_x, input.to_y);
            let (from_x, from_y) = super::desktop_screenshot_point(from_x, from_y).await;
            let (to_x, to_y) = super::desktop_screenshot_point(to_x, to_y).await;
            let duration_ms = input.duration_ms.unwrap_or(500).min(10_000);
            let steps = input.steps.unwrap_or(20).clamp(1, 200) as usize;
            let modifiers = input.modifier.unwrap_or_default();
            let button = match input.button.unwrap_or(ClickButton::Left) {
                ClickButton::Left => DragButton::Left,
                ClickButton::Right => DragButton::Right,
                ClickButton::Middle => DragButton::Middle,
            };
            let cursor_for_drag = cursor_key.clone();
            crate::cursor::overlay::send_command(
                cursor_key.clone(),
                cursor_overlay::OverlayCommand::SetPressed(true),
            );
            let result = tokio::task::spawn_blocking(move || {
                let modifier_refs: Vec<&str> = modifiers.iter().map(String::as_str).collect();
                crate::input::mouse::drag_at_xy_foreground_observed(
                    from_x,
                    from_y,
                    to_x,
                    to_y,
                    duration_ms,
                    steps,
                    &modifier_refs,
                    button,
                    move |x, y| {
                        crate::cursor::overlay::send_command(
                            cursor_for_drag.clone(),
                            cursor_overlay::track_pointer_command(x, y),
                        );
                    },
                )
            })
            .await;
            crate::cursor::overlay::send_command(
                cursor_key.clone(),
                cursor_overlay::OverlayCommand::SetPressed(false),
            );
            if matches!(&result, Ok(Ok(()))) {
                self.state
                    .cursor_registry
                    .update_position(&cursor_key, to_x, to_y);
            }
            return match result {
                Ok(Ok(())) => ToolResult::text(format!(
                    "Dragged desktop from ({from_x:.1}, {from_y:.1}) to ({to_x:.1}, {to_y:.1})."
                ))
                .with_structured(serde_json::json!({
                    "scope": "desktop",
                    "path": "hid",
                    "effect": "unverifiable"
                })),
                Ok(Err(error)) => ToolResult::error(format!("desktop drag failed: {error}")),
                Err(error) => ToolResult::error(format!("desktop drag task failed: {error}")),
            };
        }
        let pid = match args.require_i32("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        // delivery_mode: foreground briefly fronts the window before the
        // press-drag-release gesture (the explicit last resort for surfaces
        // that drop background CGEvents), via the same skylight assist click
        // uses. Requires a window_id to have a window to front.
        // delivery_mode が foreground の場合、ボタンを押してドラッグし、離す操作の
        // 前にウィンドウを一時的に最前面にする。バックグラウンドの CGEvent を
        // 受け付けない画面で明示的に選ぶ最後の手段で、click と同じ skylight の
        // 補助処理を使う。前面に出すウィンドウを特定するため、window_id が必須となる。
        let delivery_mode = super::DeliveryMode::parse(args.opt_str("delivery_mode").as_deref());
        // 【補足】macOS ではバックグラウンドのドラッグイベントを確実に届けられないため、明示的に拒否し、
        // "sent": false（何も送っていない）を構造化結果で伝える。エージェントは set_value 等の代替手段を選べる。
        if !delivery_mode.is_foreground() {
            return ToolResult::error(
                "Background drag is unavailable on macOS; use set_value for a slider or another semantic action."
                    .to_owned(),
            )
            .with_structured(serde_json::json!({ "code": "unsupported_on_platform", "sent":false }));
        }
        // Coerce integer or float from JSON for coordinate fields.
        // 座標フィールドの JSON 値として整数と浮動小数点数のどちらも受け取り、変換する。
        let coerce = |key: &str| -> Option<f64> {
            args.opt_f64(key)
                .or_else(|| args.opt_i64(key).map(|i| i as f64))
        };

        let mut from_x = match coerce("from_x") {
            Some(v) => v,
            None => return ToolResult::error("Missing required parameter: from_x"),
        };
        let mut from_y = match coerce("from_y") {
            Some(v) => v,
            None => return ToolResult::error("Missing required parameter: from_y"),
        };
        let mut to_x = match coerce("to_x") {
            Some(v) => v,
            None => return ToolResult::error("Missing required parameter: to_x"),
        };
        let mut to_y = match coerce("to_y") {
            Some(v) => v,
            None => return ToolResult::error("Missing required parameter: to_y"),
        };

        let window_id = args.opt_u64("window_id").map(|v| v as u32);
        let duration_ms = args.u64_or("duration_ms", 500);
        let steps = args.u64_or("steps", 20) as usize;
        let from_zoom = args.bool_or("from_zoom", false);
        let button_str = args.str_or("button", "left");
        let modifiers: Vec<String> = args.str_array("modifier");

        let button = match button_str.to_lowercase().as_str() {
            "left" => DragButton::Left,
            "right" => DragButton::Right,
            "middle" => DragButton::Middle,
            other => {
                return ToolResult::error(format!(
                    "Unknown button \"{other}\" — expected left, right, or middle."
                ))
            }
        };

        // 【補足】座標変換は 2 通りのどちらか一方:
        // - from_zoom=true: zoom ツールで拡大した画像上の座標 → ウィンドウ座標（zoom_registry の情報を使う）。
        // - それ以外: get_window_state が縮小したスクリーンショットを返していた場合、その縮小率（ratio）で
        //   元のピクセル座標に戻す（例: 半分に縮小なら ratio=2 を掛ける）。
        // from_zoom: translate from last zoom crop context.
        // from_zoom は直近の拡大用切り抜き領域を基準に座標を変換する。
        if from_zoom {
            match self.state.zoom_registry.get(pid) {
                Some(ctx) => {
                    let (wx, wy) = ctx.zoom_to_window(from_x, from_y);
                    let (wx2, wy2) = ctx.zoom_to_window(to_x, to_y);
                    from_x = wx;
                    from_y = wy;
                    to_x = wx2;
                    to_y = wy2;
                }
                None => {
                    return ToolResult::error(format!(
                        "from_zoom=true but no zoom context for pid {pid}. Call zoom first."
                    ))
                }
            }
        } else if let Some(ratio) = self.state.resize_registry.ratio(pid, window_id) {
            from_x *= ratio;
            from_y *= ratio;
            to_x *= ratio;
            to_y *= ratio;
        }

        // Translate window-local screenshot pixels → screen coordinates, and
        // window-local logical coords for CGEventSetWindowLocation. Both ends of
        // the drag resolve against ONE frame, so a window that closed mid-call
        // refuses rather than dragging across the desktop behind it.
        // ウィンドウ内のスクリーンショットのピクセル値を画面座標と、CGEventSetWindowLocation 用の
        // ウィンドウ内の論理座標に変換する。ドラッグの両端を一つのフレームで解決し、呼び出し
        // の途中でウィンドウが閉じた場合には背後のデスクトップをドラッグせず操作を拒否する。
        let (from_sx, from_sy, from_lx, from_ly, to_sx, to_sy, to_lx, to_ly) =
            if let Some(wid) = window_id {
                match super::px_frame::resolve_or_refuse(wid).await {
                    Ok(frame) => {
                        let (fsx, fsy, flx, fly) = frame.to_screen(from_x, from_y);
                        let (tsx, tsy, tlx, tly) = frame.to_screen(to_x, to_y);
                        (fsx, fsy, flx, fly, tsx, tsy, tlx, tly)
                    }
                    Err(refusal) => return refusal,
                }
            } else {
                (from_x, from_y, from_x, from_y, to_x, to_y, to_x, to_y)
            };

        // Animate agent cursor along drag path (start → end).
        // エージェントのカーソルをドラッグ経路の始点から終点までアニメーションで移動する。
        if let Some(wid) = window_id {
            crate::cursor::overlay::send_command(
                cursor_key.clone(),
                cursor_overlay::OverlayCommand::PinAbove(wid as u64),
            );
        }
        crate::cursor::overlay::animate_cursor_to(cursor_key.clone(), from_sx, from_sy).await;

        // ── Focus-suppression wrap (Swift WindowChangeDetector + FocusGuard) ──
        // Drags can trigger drag-and-drop side-effects that spawn helper
        // windows (drop on Dock, drop on background app icon) and the
        // mouseDown half-event alone can activate the target app on some
        // Chromium builds. Wrap to catch + report both.
        // フォーカス変化の抑制（Swift の WindowChangeDetector と FocusGuard）。
        // Dock や背面のアプリのアイコンにドロップすると、ドラッグ＆ドロップの副作用で
        // 補助ウィンドウが開くことがある。一部の Chromium ビルドでは mouseDown だけで
        // 対象アプリがアクティブになる。両方を検出して報告するため、操作全体を囲む。
        // 【補足】操作前の最前面アプリとウィンドウ構成を記録（snapshot）しておき、操作後に
        // finish_window_observation() で比較して、新しいウィンドウ出現やフォーカス移動を結果に付記する。
        let prior_front = apps::frontmost_pid();
        let fg = delivery_mode.is_foreground() && window_id.is_some();
        let snapshot = if fg {
            WindowChangeDetector::snapshot_without_suppression(prior_front)
        } else {
            WindowChangeDetector::snapshot(prior_front)
        };

        // Dispatch blocking drag synthesis.
        // ブロッキング処理でドラッグイベントを合成して送る。
        let mods_owned = modifiers.clone();
        let cursor_for_drag = cursor_key.clone();
        crate::cursor::overlay::send_command(
            cursor_key.clone(),
            cursor_overlay::OverlayCommand::SetPressed(true),
        );
        // 【補足】with_focus_suppressed(対象pid or None, 元の最前面, ラベル, 非同期処理):
        // 処理中に対象アプリが勝手に前面化した場合に元へ戻す仕組み。fg（フォアグラウンド）時は
        // 意図的に前面化するので None を渡して抑制を無効にする。
        // 内側では spawn_blocking でドラッグ（mouseDown → 補間した mouseDragged を steps 回 → mouseUp）を
        // 同期的に合成し、各点でオーバーレイのカーソルを追従させるコールバックを呼ぶ。
        let drag_input = focus_guard::with_focus_suppressed(
            // Foreground drag deliberately activates the target so the global
            // HID stream carries the pressed-button state. A suppression lease
            // here would race that activation and restore the prior app before
            // Chromium receives the gesture.
            // フォアグラウンドのドラッグでは意図的に対象をアクティブにし、グローバル HID のイベント列に
            // ボタンを押したままの状態を反映させる。ここでフォーカス抑制用のリースを使うと、
            // アクティブ化と競合し、ジェスチャーが Chromium に届く前に元のアプリに戻ってしまう。
            if fg { None } else { Some(pid) },
            prior_front,
            "drag.CGEvent",
            || async move {
                tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
                    let do_it = move || -> anyhow::Result<()> {
                        let m: Vec<&str> = mods_owned.iter().map(String::as_str).collect();
                        if fg {
                            prepare_foreground_drag(
                                pid,
                                window_id.expect("foreground window drag"),
                                from_sx,
                                from_sy,
                            )?;
                            let observed_cursor = cursor_for_drag.clone();
                            return crate::input::mouse::drag_at_xy_foreground_observed(
                                from_sx,
                                from_sy,
                                to_sx,
                                to_sy,
                                duration_ms,
                                steps,
                                &m,
                                button,
                                move |x, y| {
                                    crate::cursor::overlay::send_command(
                                        observed_cursor.clone(),
                                        cursor_overlay::track_pointer_command(x, y),
                                    );
                                },
                            );
                        }
                        crate::input::mouse::drag_at_xy_observed(
                            pid,
                            from_sx,
                            from_sy,
                            to_sx,
                            to_sy,
                            Some((from_lx, from_ly)),
                            Some((to_lx, to_ly)),
                            window_id,
                            duration_ms,
                            steps,
                            &m,
                            button,
                            fg,
                            move |x, y| {
                                crate::cursor::overlay::send_command(
                                    cursor_for_drag.clone(),
                                    cursor_overlay::track_pointer_command(x, y),
                                );
                            },
                        )
                    };
                    // Foreground rung: activate for the complete HID gesture,
                    // then restore the prior app after pointer capture settles.
                    // フォアグラウンドでは HID ジェスチャーの間は対象をアクティブに
                    // 保ち、ポインターキャプチャが落ち着いてから元のアプリに戻す。
                    match (fg, window_id) {
                        (true, Some(wid)) => {
                            crate::input::skylight::with_foreground_hid_activation(pid, wid, do_it)
                        }
                        _ => do_it(),
                    }
                })
                .await
            },
        )
        .await;
        let result = drag_input;
        crate::cursor::overlay::send_command(
            cursor_key.clone(),
            cursor_overlay::OverlayCommand::SetPressed(false),
        );
        if matches!(&result, Ok(Ok(()))) {
            self.state
                .cursor_registry
                .update_position(&cursor_key, to_sx, to_sy);
        }

        let changes = super::finish_window_observation(snapshot, &args).await;

        if let Some(wid) = window_id {
            crate::cursor::overlay::send_command(
                cursor_key.clone(),
                cursor_overlay::OverlayCommand::PinAbove(wid as u64),
            );
        }

        let mod_suffix = if modifiers.is_empty() {
            String::new()
        } else {
            format!(" with {}", modifiers.join("+"))
        };
        let btn_suffix = if button_str == "left" {
            String::new()
        } else {
            format!(" ({button_str} button)")
        };

        let mode_label = if fg {
            " (delivery_mode:foreground)"
        } else {
            ""
        };
        // 【補足】イベントを送れたことは分かるが、アプリ側で意図どおり動いたかはドライバーでは確認できないため
        // "verified": false とし、スクリーンショットで確認するよう LLM に促す文言を付けている。
        // 【注意: 実装との差異】この時点まで来るのは delivery_mode=foreground の場合だけだが、
        // 文言は "(background CGEvent; ...)" のままになっている。
        match result {
            Ok(Ok(())) => ToolResult::text(format!(
                "✅ Posted drag{btn_suffix}{mod_suffix} to pid {pid} \
                 from window-pixel ({}, {}) → ({}, {}), \
                 screen ({}, {}) → ({}, {}) \
                 in {duration_ms}ms / {steps} steps{mode_label} \
                 (background CGEvent; not driver-verified — confirm via screenshot).{}",
                from_x as i64, from_y as i64,
                to_x   as i64, to_y   as i64,
                from_sx as i64, from_sy as i64,
                to_sx   as i64, to_sy   as i64,
                changes.result_suffix(),
            ))
            .with_structured(serde_json::json!({
                "path": if fg { "cgevent_fg" } else { "cgevent" }, "verified": false, "effect": "unverifiable"
            })),
            Ok(Err(e)) => ToolResult::error(format!("drag failed: {e}")),
            Err(e)     => ToolResult::error(format!("Task error: {e}")),
        }
    }
}
