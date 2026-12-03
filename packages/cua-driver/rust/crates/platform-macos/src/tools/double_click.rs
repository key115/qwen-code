use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;
use std::sync::Arc;

use crate::ax::bindings::{
    copy_action_names, element_screen_center, kAXErrorSuccess, perform_action, AXUIElementRef,
};

use super::ToolState;

// 【補足】このファイルの役割: MCP ツール `double_click` の macOS 実装。登録は tools/mod.rs。
// 対象の指定方法は 2 通り:
//   1. AX 経路: element_index（または element_token）+ window_id で、get_window_state が返した
//      アクセシビリティ（AX）要素を指定する。AXOpen（「開く」操作）に対応した要素ならそれを実行し、
//      非対応なら要素の中心座標をダブルクリックする。
//   2. ピクセル経路: x, y 座標を直接指定する（window_id があればウィンドウ内座標として扱う）。
// app_context=true の場合は click.rs の invoke_app_click() に count=2 で丸ごと委譲する。
// 「バックグラウンド配送」（対象アプリを最前面にせずにイベントを届ける）が既定で、届かない画面向けに
// delivery_mode=foreground（一時的に最前面化）を選べる。多くの共通処理は click.rs と共有している。
pub struct DoubleClickTool {
    state: Arc<ToolState>,
}

// 【補足】バックグラウンド操作の安全判定（gate_background_window_action）に渡す「操作の種類」を決める。
// AXOpen 対応要素は AxSemantic（AX API で直接操作）、それ以外は WindowPointer（ウィンドウ宛てのマウスイベント）。
// 種類によって事前に確認すべき条件が違うため、送信前に 1 つだけ確定させる。
fn background_action_for_element(
    has_ax_open: bool,
) -> cua_driver_core::background_input::BackgroundAction {
    if has_ax_open {
        cua_driver_core::background_input::BackgroundAction::AxSemantic
    } else {
        cua_driver_core::background_input::BackgroundAction::WindowPointer
    }
}

impl DoubleClickTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "double_click".into(),
        description:
            "Double-click at (x, y) or on an AX element identified by element_index + window_id.\n\n\
             AX path (element_index provided): performs `AXOpen` when the element advertises it \
             (Finder items, openable list rows/cells); otherwise resolves the element's on-screen \
             center and falls back to a pixel double-click there.\n\n\
             Pixel path (x, y provided): two down/up pairs ~80 ms apart at the given coordinates."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            "required": ["pid"],
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "pid":           { "type": "integer" },
                "x":             { "type": "number",  "description": "Screen X coordinate (pixel path)." },
                "y":             { "type": "number",  "description": "Screen Y coordinate (pixel path)." },
                "window_id":     { "type": "integer", "description": "CGWindowID. Required when element_index is used. Optional when element_token is supplied (the token carries it)." },
                "element_index": cua_driver_core::tool_schema::element_index_schema(),
                "element_token": cua_driver_core::tool_schema::element_token_schema(),
                "snapshot_id": cua_driver_core::tool_schema::snapshot_id_schema(),
                "app_context": { "type": "boolean", "description": "Use app-bound native click routing." },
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
impl Tool for DoubleClickTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        // 【補足】app_context=true なら、ボタン左・回数 2 を引数に書き足して click の
        // アプリ単位ルーティング処理へ委譲する（ダブルクリック専用の処理はここでは行わない）。
        if args.bool_or("app_context", false) {
            let mut args = args;
            args["button"] = serde_json::json!("left");
            args["count"] = serde_json::json!(2);
            return super::click::invoke_app_click(Arc::clone(&self.state), args).await;
        }
        let pid = match args.require_i32("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        // delivery_mode: foreground briefly fronts the window before the pixel
        // double-click (the explicit last resort for surfaces that drop
        // background CGEvents), via the same skylight assist click uses.
        // delivery_mode が foreground の場合、座標指定のダブルクリック前にウィンドウを
        // 一時的に最前面にする。バックグラウンドの CGEvent を受け付けない画面で
        // 明示的に選ぶ最後の手段で、click と同じ skylight の補助処理を使う。
        let delivery_mode = super::DeliveryMode::parse(args.opt_str("delivery_mode").as_deref());
        let cursor_key = super::cursor_tools::resolve_cursor_key(&args);
        // Surface 6: token / index precedence — see click.rs for the
        // canonical comment.
        // Surface 6 のトークンとインデックスの優先順位。基準となる説明は click.rs を参照。
        let element_token_arg = args.opt_str("element_token");
        let window_id_arg = args.opt_u64("window_id").map(|v| v as u32);
        let element_index_arg = args.opt_u64("element_index").map(|v| v as usize);
        let resolved = match cua_driver_core::element_token::resolve_element_args(
            pid,
            element_index_arg,
            element_token_arg.as_deref(),
            args.opt_str("snapshot_id").as_deref(),
            window_id_arg,
            "double_click",
        ) {
            Ok(r) => r,
            Err(e) => return e,
        };
        // 【補足】resolve_element_args() は element_token / element_index / snapshot_id を検証・統合し、
        // 「要素指定なし（None）」か「どのウィンドウのどの要素か（Element）」に正規化する。
        // 以降は (element_index, window_id) の組で AX 経路かピクセル経路かを判定する。
        let element_cache = crate::ax::cache::BoundElementCache::from_resolved(&resolved);
        let (element_index, window_id) = match resolved {
            cua_driver_core::element_token::ResolvedElement::None => (None, window_id_arg),
            cua_driver_core::element_token::ResolvedElement::Element {
                window_id: wid,
                element_index: idx,
                via_token: _,
                ..
            } => (Some(idx), wid),
        };

        // ── AX element path ──────────────────────────────────────────────────
        // AX 要素を指定する経路。
        if let (Some(idx), Some(wid)) = (element_index, window_id) {
            // Retain out of the cache so a concurrent get_window_state can't
            // free the element mid-action (use-after-free → daemon crash).
            // 要素をキャッシュから取得するときに参照を保持する。並行する get_window_state が
            // 操作中に要素を解放すると、解放済みメモリを参照してデーモンがクラッシュする。
            let element_guard = match element_cache.get_element_retained(pid, wid, idx) {
                Some(e) => e,
                None => {
                    return ToolResult::error(format!(
                        "Element index {idx} not found. Call get_window_state first."
                    ))
                }
            };
            let element_ptr = element_guard.as_ptr();

            // Choose one background actuator before dispatch. An element that
            // advertises AXOpen uses the exact semantic route; all other
            // elements require the stricter routed-pointer proof. Do not let a
            // failed AXOpen silently cross into an ungated pointer fallback.
            // 送信前にバックグラウンドで使う操作方法を一つ選ぶ。要素が AXOpen に対応していれば、
            // その要素に直接 AX 操作を行う。それ以外ではポインターの配送先をより厳密に
            // 確認する。AXOpen の失敗から、確認を経ずにポインター操作へ移行してはならない。
            // 【補足】AX API 呼び出しは同期処理なので spawn_blocking で実行する。失敗時は false 扱い。
            // `_mutation_lease` は判定を通過したときに得られる利用権で、変数が生きている間（この関数の
            // 終わりまで）同じ PID への他の変更操作と排他される。`_` 始まりの名前でも束縛は保持される点に注意
            // （`let _ = ...` と違い即座に破棄されない）。foreground 指定時は判定を省略する。
            let has_ax_open = tokio::task::spawn_blocking(move || unsafe {
                copy_action_names(element_ptr as AXUIElementRef)
                    .iter()
                    .any(|action| action == "AXOpen")
            })
            .await
            .unwrap_or(false);
            let _mutation_lease = if !delivery_mode.is_foreground() {
                let action = background_action_for_element(has_ax_open);
                match super::gate_background_window_action(pid, wid, Some(element_ptr), action)
                    .await
                {
                    Ok(lease) => Some(lease),
                    Err(refusal_result) => return refusal_result,
                }
            } else {
                None
            };

            // Thread the resolved session cursor key into the blocking AX path
            // so its ClickPulse lands on THIS session's cursor, not "default".
            // 解決済みのセッションのカーソルキーをブロッキング AX 処理まで渡し、
            // ClickPulse を「default」ではなくこのセッションのカーソルに表示する。
            let ck = cursor_key.clone();
            let result = tokio::task::spawn_blocking(move || {
                ax_double_click(
                    pid,
                    wid,
                    element_ptr,
                    idx,
                    &ck,
                    has_ax_open,
                    delivery_mode.is_foreground(),
                )
            })
            .await;

            return match result {
                Ok(Ok(result)) => result,
                Ok(Err(e)) => ToolResult::error(format!("double_click failed: {e}")),
                Err(e) => ToolResult::error(format!("Task error: {e}")),
            };
        }

        // ── Pixel path ───────────────────────────────────────────────────────
        // ピクセル座標を指定する経路。
        let mut cx = match args.get("x").and_then(|v| v.as_f64()) {
            Some(v) => v,
            None => {
                return ToolResult::error(
                    "Either element_index + window_id or x + y must be provided.",
                )
            }
        };
        let mut cy = match args.get("y").and_then(|v| v.as_f64()) {
            Some(v) => v,
            None => return ToolResult::error("Missing required parameter: y"),
        };

        // Scale back from downscaled-image space to native pixels when needed.
        // 必要に応じて縮小画像の座標を元のピクセル座標に戻す。
        if let Some(ratio) = self.state.resize_registry.ratio(pid, window_id) {
            cx *= ratio;
            cy *= ratio;
        }

        // Window-local → screen coordinate translation + win-local logical coords
        // for CGEventSetWindowLocation (shared with click.rs via px_frame, which
        // refuses a window with no live frame instead of silently treating the
        // local point as screen-absolute).
        // ウィンドウ内の座標を画面座標に変換し、CGEventSetWindowLocation 用の
        // ウィンドウ内の論理座標も求める。click.rs と共用する px_frame は、現在のフレームを
        // 取得できない場合にローカル座標を画面の絶対座標として扱わず、操作を拒否する。
        let (screen_x, screen_y, win_local_x, win_local_y) = if let Some(wid) = window_id {
            match super::px_frame::resolve_or_refuse(wid).await {
                Ok(frame) => {
                    let translated = frame.to_screen(cx, cy);
                    if !delivery_mode.is_foreground()
                        && (translated.2 < 0.0
                            || translated.3 < 0.0
                            || translated.2 > frame.bounds.width
                            || translated.3 > frame.bounds.height)
                    {
                        return ToolResult::error(format!(
                            "double_click: window-local point ({:.1}, {:.1}) pt lies outside \
                             window {wid}'s {:.0}×{:.0} pt frame; background delivery refused",
                            translated.2, translated.3, frame.bounds.width, frame.bounds.height
                        ));
                    }
                    translated
                }
                Err(refusal) => return refusal,
            }
        } else {
            (cx, cy, cx, cy)
        };

        // 【補足】ピクセル経路のバックグラウンド判定。window_id が無い（画面座標そのまま）場合は
        // 特定ウィンドウを対象にしないので判定しない。
        let _mutation_lease = if !delivery_mode.is_foreground() {
            if let Some(wid) = window_id {
                match super::gate_background_window_action(
                    pid,
                    wid,
                    None,
                    cua_driver_core::background_input::BackgroundAction::WindowPointer,
                )
                .await
                {
                    Ok(lease) => Some(lease),
                    Err(refusal_result) => return refusal_result,
                }
            } else {
                None
            }
        } else {
            None
        };

        // 【補足】LibreOffice は座標クリックが正しく届かないため、イベント送信前に拒否する（詳細は click.rs）。
        if let Some(refusal) =
            super::click::libreoffice_pixel_refusal(crate::apps::bundle_id_for_pid(pid).as_deref())
        {
            return refusal;
        }

        // Pin overlay above the target window before animating.
        // アニメーション前にオーバーレイを対象ウィンドウの上に固定する。
        if let Some(wid) = window_id {
            crate::cursor::overlay::send_command(
                cursor_key.clone(),
                cursor_overlay::OverlayCommand::PinAbove(wid as u64),
            );
        }
        // Animate cursor to the click point; wait for arrival before firing.
        // カーソルをクリック位置までアニメーションで移動し、到着を待ってからイベントを送る。
        crate::cursor::overlay::animate_cursor_to(cursor_key.clone(), screen_x, screen_y).await;
        crate::cursor::overlay::send_command(
            cursor_key.clone(),
            cursor_overlay::OverlayCommand::ClickPulse {
                x: screen_x,
                y: screen_y,
            },
        );

        // 【補足】実際のイベント送信。click_at_xy_with_window_delivery の引数 2 はクリック回数、
        // &[] は修飾キーなし。window_id があればウィンドウ宛てに、無ければ画面座標へ送る。
        // 成功しても相手アプリが反応したかは確認できないため、結果は "verified": false /
        // "effect": "unverifiable" と正直に報告する。
        let fg = delivery_mode.is_foreground() && window_id.is_some();
        let result = tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
            let do_click = move || -> anyhow::Result<()> {
                if let Some(wid) = window_id {
                    crate::input::mouse::click_at_xy_with_window_delivery(
                        pid,
                        screen_x,
                        screen_y,
                        win_local_x,
                        win_local_y,
                        wid,
                        2,
                        &[],
                        crate::input::mouse::WindowClickDelivery::from_foreground(fg),
                    )
                } else {
                    crate::input::mouse::click_at_xy(pid, screen_x, screen_y, 2, &[])
                }
            };
            // Foreground rung: brief front → double-click → restore prior frontmost.
            // フォアグラウンドの経路では対象を一時的に最前面にし、
            // ダブルクリックした後、元の最前面のアプリに戻す。
            match (fg, window_id) {
                (true, Some(wid)) => {
                    crate::input::skylight::with_foreground_assist(
                        pid as libc::pid_t,
                        wid,
                        do_click,
                    )?;
                    Ok(())
                }
                _ => do_click(),
            }
        })
        .await;

        let mode_label = if fg {
            " (delivery_mode:foreground)"
        } else {
            ""
        };
        match result {
            Ok(Ok(())) => ToolResult::text(format!("✅ Double-clicked at ({screen_x:.1}, {screen_y:.1}){mode_label}."))
                .with_structured(serde_json::json!({
                    "path": if fg { "cgevent_fg" } else { "cgevent" }, "verified": false, "effect": "unverifiable"
                })),
            Ok(Err(e)) => ToolResult::error(format!("Double-click failed: {e}")),
            Err(e)     => ToolResult::error(format!("Task error: {e}")),
        }
    }
}

// ── Blocking AX path ─────────────────────────────────────────────────────────
// ブロッキング AX 処理。

// 【補足】spawn_blocking 内（別スレッド）で実行される AX 経路の本体。
// element_ptr は生ポインタを usize として受け取る（スレッド間で渡すため）。呼び出し側の
// element_guard が参照を保持しているので、ここで使っている間に解放されることはない。
// AXOpen 失敗時は座標クリックへ逃げず、「未確認」の結果を返す（上の invoke のコメント参照）。
fn ax_double_click(
    pid: i32,
    wid: u32,
    element_ptr: usize,
    idx: usize,
    cursor_key: &str,
    has_ax_open: bool,
    foreground: bool,
) -> anyhow::Result<ToolResult> {
    let element = element_ptr as AXUIElementRef;

    // Try AXOpen first (Finder items, openable list rows, document cells).
    // Finder の項目、開くことができるリスト行、文書のセルなどでは、最初に AXOpen を試す。
    if has_ax_open {
        let err = unsafe { perform_action(element, "AXOpen") };
        if err == kAXErrorSuccess {
            return Ok(ToolResult::text(format!(
                "AXOpen performed on element [{idx}]."
            )));
        }
        return Ok(super::ax_action_unconfirmed("AXOpen", Some(idx), err));
    }

    if let Some(refusal) =
        super::click::libreoffice_pixel_refusal(crate::apps::bundle_id_for_pid(pid).as_deref())
    {
        return Ok(refusal);
    }

    // Resolve screen center and fall back to pixel double-click.
    // 要素の画面上の中心を求め、その座標でのダブルクリックに切り替える。
    let (cx, cy) = unsafe { element_screen_center(element) }
        .ok_or_else(|| anyhow::anyhow!("Cannot resolve screen center for element [{idx}]"))?;

    // Drive THIS session's cursor (threaded in via `cursor_key`), not "default".
    // `cursor_key` で渡されたこのセッションのカーソルを動かす。「default」は使わない。
    crate::cursor::overlay::send_command(
        cursor_key.to_owned(),
        cursor_overlay::OverlayCommand::ClickPulse { x: cx, y: cy },
    );
    // Use the window-local primitive (not bare click_at_xy): a plain
    // click_at_xy does NOT reliably reach a backgrounded / non-key window — it
    // no-ops on AppKit controls that hit-test the window-local stamp. Mirror the
    // delivering path the `click` pixel branch uses so the double-click actually
    // lands without foregrounding the app.
    // Window-routed target: we MUST have the window's bounds to translate the
    // screen center into a window-local stamp. If bounds are missing, refuse
    // rather than stamping screen coords as window-local — that no-ops or hits
    // the wrong location while still routing to `wid`.
    // 素の click_at_xy は使わず、ウィンドウ内座標を指定するプリミティブを使う。click_at_xy だけ
    // ではバックグラウンドのウィンドウやキーウィンドウ以外への配送が安定せず、イベントに
    // 記録されたウィンドウ内座標でヒットテストする AppKit コントロールでは何も起きない。
    // `click` のピクセル経路と同じ方法で、アプリを最前面にせずにダブルクリックを届ける。
    // 配送先はウィンドウなので、画面上の中心点からウィンドウ内座標を求めるには、そのウィンドウの
    // 境界が必須となる。境界を得られない場合は操作を拒否する。画面座標をウィンドウ内座標として
    // 記録すると、`wid` には配送されても何も起きなかったり、別の場所に当たったりする。
    let (wx, wy) = crate::windows::window_bounds_by_id(wid)
        .map(|b| (cx - b.x, cy - b.y))
        .ok_or_else(|| {
            anyhow::anyhow!(
                "Cannot resolve window bounds for window_id {wid}; refusing to stamp \
             screen coordinates as window-local for element [{idx}]."
            )
        })?;
    crate::input::mouse::click_at_xy_with_window_delivery(
        pid,
        cx,
        cy,
        wx,
        wy,
        wid,
        2,
        &[],
        crate::input::mouse::WindowClickDelivery::from_foreground(foreground),
    )?;
    Ok(ToolResult::text(format!(
        "✅ Double-clicked element [{idx}] at ({cx:.1}, {cy:.1})."
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】AXOpen の有無で操作種類が AxSemantic / WindowPointer に正しく分かれることを検証する。
    // 取り違えると、安全判定が別条件で行われ、確認なしのポインター操作が通ってしまう恐れがある。
    #[test]
    fn background_element_route_does_not_guess_across_actuator_classes() {
        assert_eq!(
            background_action_for_element(true),
            cua_driver_core::background_input::BackgroundAction::AxSemantic
        );
        assert_eq!(
            background_action_for_element(false),
            cua_driver_core::background_input::BackgroundAction::WindowPointer
        );
    }
}
