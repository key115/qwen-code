use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;
use std::sync::Arc;

use crate::ax::bindings::{
    copy_action_names, copy_string_attr, kAXErrorSuccess, perform_action, AXUIElementRef,
};

use super::ToolState;

// 【補足】このファイルの役割: macOS 向け CUA（Computer Use Agent）ドライバーの `right_click` ツール。
// AI エージェントが「この要素/この座標を右クリックして」と依頼したときの実処理を担う。
// 経路は 3 つある:
//   1. app_context=true → click.rs の invoke_app_click() に button="right" で委譲する。
//   2. 要素指定（element_index / element_token）→ AXShowMenu（アクセシビリティ API の
//      「コンテキストメニュー表示」アクション）を試し、未対応なら要素中心をピクセル右クリック。
//   3. 座標指定（x, y）→ CGEvent（macOS の低レベル入力イベント）で右ボタンの押下/解放を合成。
// tools/mod.rs のツール登録処理で pid_window_guarded() に包まれて registry に登録される。
// 関連: click.rs（左クリック、libreoffice_pixel_refusal 等を共有）、px_frame.rs（座標変換）。

// 【補足】ツール本体。state はデーモン全体で共有する状態（縮小画像の比率レジストリ等）で、
// Arc（参照カウント付き共有ポインタ。Java の共有参照に近いが、スレッド間共有を型で保証する）で保持する。
pub struct RightClickTool {
    state: Arc<ToolState>,
}

impl RightClickTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

// 【補足】ツール定義（名前・説明・入力 JSON Schema）を一度だけ生成してキャッシュする。
// OnceLock は Java の遅延初期化シングルトン（double-checked locking）に相当する。
// description と input_schema は MCP の tools/list で LLM にそのまま見せる文字列なので、
// LLM がどの引数を組み合わせるべきかを判断する材料になる。
static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "right_click".into(),
        description:
            "Right-click against a target pid. Two addressing modes:\n\n\
             - `element_index` + `window_id` (from the last `get_window_state` snapshot) — \
               performs `AXShowMenu` on the cached element. Pure AX RPC, works on backgrounded / \
               hidden windows, no cursor move or focus steal. Requires a prior \
               `get_window_state(pid, window_id)` in this turn.\n\n\
             - `x`, `y` — synthesizes `rightMouseDown` / `rightMouseUp` CGEvent pair posted \
               to the pid. Driver converts image-pixel → screen-point internally. \
               `modifier` forces the CGEvent path (AX actions don't propagate modifier keys).\n\n\
             Exactly one of `element_index` or (`x` AND `y`) must be provided. `pid` always \
             required. `window_id` required when `element_index` is used."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            "required": ["pid"],
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "pid": { "type": "integer", "description": "Target process ID." },
                "element_index": cua_driver_core::tool_schema::element_index_schema(),
                "element_token": cua_driver_core::tool_schema::element_token_schema(),
                "snapshot_id": cua_driver_core::tool_schema::snapshot_id_schema(),
                "window_id": {
                    "type": "integer",
                    "description": "CGWindowID. Required when element_index is used. Optional when element_token is supplied (the token carries it)."
                },
                "x": {
                    "type": "number",
                    "description": "X in window-local screenshot pixels. Must be provided together with y."
                },
                "y": {
                    "type": "number",
                    "description": "Y in window-local screenshot pixels. Must be provided together with x."
                },
                "modifier": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Modifier keys held during the right-click: cmd/shift/option/ctrl. Pixel path only."
                },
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
impl Tool for RightClickTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        // 【補足】app_context=true の場合はアプリ単位のネイティブクリック経路に丸ごと委譲する。
        // 右クリックであることを button="right"、count=1 で伝えるだけで、以降の処理は click.rs 側。
        if args.bool_or("app_context", false) {
            let mut args = args;
            args["button"] = serde_json::json!("right");
            args["count"] = serde_json::json!(1);
            return super::click::invoke_app_click(Arc::clone(&self.state), args).await;
        }
        let pid = match args.require_i32("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        // delivery_mode: foreground briefly fronts the window before the pixel
        // right-click (the explicit last resort for surfaces that drop
        // background CGEvents), via the same skylight assist click uses. The AX
        // (AXShowMenu) path is background-by-design and untouched.
        // delivery_mode が foreground の場合、座標指定の右クリックに先立って、click と
        // 同じ skylight 補助処理でウィンドウを一時的に最前面にする。バックグラウンドの
        // CGEvent を受け付けない画面で明示的に選ぶ最後の手段である。AX（AXShowMenu）の
        // 経路はバックグラウンドでの実行を前提としており、この設定の影響を受けない。
        let delivery_mode = super::DeliveryMode::parse(args.opt_str("delivery_mode").as_deref());
        let cursor_key = super::cursor_tools::resolve_cursor_key(&args);

        // Surface 6: element_token / element_index precedence resolution.
        // Surface 6 における element_token と element_index の優先順位の解決。
        let element_token_arg = args.opt_str("element_token");
        let window_id_arg = args.opt_u64("window_id").map(|v| v as u32);
        let element_index_arg = args.opt_u64("element_index").map(|v| v as usize);
        let resolved = match cua_driver_core::element_token::resolve_element_args(
            pid,
            element_index_arg,
            element_token_arg.as_deref(),
            args.opt_str("snapshot_id").as_deref(),
            window_id_arg,
            "right_click",
        ) {
            Ok(r) => r,
            Err(e) => return e,
        };
        // 【補足】resolve_element_args() は element_token（スナップショット ID や window_id を
        // 内包するトークン）と element_index + window_id のどちらで指定されたかを統一形式に変換する。
        // ResolvedElement::None は「要素指定なし」（＝座標指定経路）を意味する。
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
        let x = args.opt_f64("x");
        let y = args.opt_f64("y");
        let has_xy = x.is_some() && y.is_some();
        let partial_xy = x.is_some() != y.is_some();
        let modifiers: Vec<String> = args.str_array("modifier");

        // 【補足】引数の組み合わせ検証。LLM が誤った組み合わせを渡した場合に、
        // 何が足りないか/多すぎるかを具体的なエラー文で返し、次の呼び出しで修正させる。
        if partial_xy {
            return ToolResult::error("Provide both x and y together, not just one.");
        }
        if element_index.is_some() && has_xy {
            return ToolResult::error("Provide either element_index or (x, y), not both.");
        }
        if element_index.is_none() && !has_xy {
            return ToolResult::error(
                "Provide element_index or (x, y) to address the right-click target.",
            );
        }
        if element_index.is_some() && window_id.is_none() {
            return ToolResult::error("window_id is required when element_index is used.");
        }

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

            // 【補足】gate_background_window_action()（tools/mod.rs）は PID 単位の排他ロックを取り、
            // 対象ウィンドウへのバックグラウンド操作が許可されるかを判定する。拒否時は理由付きの
            // ToolResult が Err で返るのでそのまま返却する。戻り値の lease を保持している間は
            // 同じ PID への他の変更操作が待たされる（Java の Lock を try-with-resources で持つイメージ）。
            let mutation_lease = match super::gate_background_window_action(
                pid,
                wid,
                Some(element_ptr),
                cua_driver_core::background_input::BackgroundAction::AxSemantic,
            )
            .await
            {
                Ok(lease) => lease,
                Err(refusal_result) => return refusal_result,
            };

            // 【補足】AX API 呼び出しは同期（ブロッキング）なので、非同期ランタイム tokio の
            // ワーカースレッドを塞がないよう spawn_blocking で専用スレッドに逃がす。
            // 戻り値 Some = AXShowMenu で処理完了、None = 未対応なのでピクセル経路へフォールバック。
            let ax_result =
                tokio::task::spawn_blocking(move || try_ax_show_menu(element_ptr, idx)).await;
            match ax_result {
                Ok(Some(result)) => return result,
                Ok(None) => {}
                Err(error) => return ToolResult::error(format!("Task error: {error}")),
            }

            if let Some(refusal) = super::click::libreoffice_pixel_refusal(
                crate::apps::bundle_id_for_pid(pid).as_deref(),
            ) {
                return refusal;
            }
            // 【補足】ピクセル操作はポインタイベントなので、AX 操作より厳しい条件
            // （BackgroundAction::WindowPointer）で再判定する。ロックは保持したまま。
            if let Err(refusal_result) = mutation_lease
                .gate_again(
                    wid,
                    Some(element_ptr),
                    cua_driver_core::background_input::BackgroundAction::WindowPointer,
                )
                .await
            {
                return refusal_result;
            }
            let pointer_result = tokio::task::spawn_blocking(move || {
                pixel_right_click_element(element_ptr, idx, pid, wid)
            })
            .await;
            return match pointer_result {
                Ok(Ok(message)) => ToolResult::text(message),
                Ok(Err(error)) => ToolResult::error(format!("Right-click failed: {error}")),
                Err(error) => ToolResult::error(format!("Task error: {error}")),
            };
        }

        // ── Pixel path ───────────────────────────────────────────────────────
        // ピクセル座標を指定する経路。
        let (mut cx, mut cy) = (x.unwrap(), y.unwrap());
        // Scale back from downscaled-image space to native pixels when needed.
        // 必要に応じて縮小画像の座標を元のピクセル座標に戻す。
        if let Some(ratio) = self.state.resize_registry.ratio(pid, window_id) {
            cx *= ratio;
            cy *= ratio;
        }

        // Window-local → screen coordinate translation + win-local logical coords
        // for CGEventSetWindowLocation (shared with click.rs via px_frame, which
        // refuses a window with no live frame).
        // ウィンドウ内の座標を画面座標に変換し、CGEventSetWindowLocation 用の
        // ウィンドウ内の論理座標も求める。click.rs と共用する px_frame は
        // 現在のフレームが取得できないウィンドウへの操作を拒否する。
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
                            "right_click: window-local point ({:.1}, {:.1}) pt lies outside \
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

        // 【補足】バックグラウンド配送のときだけ排他ロックと可否判定を行う。変数名の先頭 `_` は
        // 「使わないが、スコープ終了まで保持してロックを維持する」ことを示す Rust の慣習。
        // foreground 指定時は実際にウィンドウを前面化するため、このゲートを通さない。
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

        let mod_suffix = if modifiers.is_empty() {
            String::new()
        } else {
            format!(" with {}", modifiers.join("+"))
        };

        let fg = delivery_mode.is_foreground() && window_id.is_some();
        let result = tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
            let do_it = move || -> anyhow::Result<()> {
                let m: Vec<&str> = modifiers.iter().map(String::as_str).collect();
                if let Some(wid) = window_id {
                    crate::input::mouse::right_click_at_xy_with_window_local(
                        pid,
                        screen_x,
                        screen_y,
                        win_local_x,
                        win_local_y,
                        wid,
                        &m,
                    )
                } else {
                    crate::input::mouse::right_click_at_xy(pid, screen_x, screen_y, &m)
                }
            };
            // Foreground rung: brief front → right-click → restore prior frontmost.
            // フォアグラウンドの経路では対象を一時的に最前面にし、
            // 右クリックした後、元の最前面のアプリに戻す。
            match (fg, window_id) {
                (true, Some(wid)) => {
                    crate::input::skylight::with_foreground_assist(pid as libc::pid_t, wid, do_it)?;
                    Ok(())
                }
                _ => do_it(),
            }
        })
        .await;
        let mode_label = if fg {
            " (delivery_mode:foreground)"
        } else {
            ""
        };
        // 【補足】result は二重の Result: 外側は spawn_blocking のタスク自体の成否（パニック等）、
        // 内側は右クリック処理の成否。CGEvent は送りっぱなしで効果を確認できないため、
        // structured の verified=false / effect="unverifiable" で「未検証」であることを LLM に伝える。
        match result {
            Ok(Ok(())) => ToolResult::text(format!("Right-clicked{mod_suffix} at ({screen_x:.1}, {screen_y:.1}){mode_label}."))
                .with_structured(serde_json::json!({
                    "path": if fg { "cgevent_fg" } else { "cgevent" }, "verified": false, "effect": "unverifiable"
                })),
            Ok(Err(e)) => ToolResult::error(format!("Right-click failed: {e}")),
            Err(e)     => ToolResult::error(format!("Task error: {e}")),
        }
    }
}

// ── Blocking AX path ─────────────────────────────────────────────────────────
// ブロッキング AX 処理。

// 【補足】要素ポインタは usize（整数）としてスレッド間で受け渡し、ここで AXUIElementRef に戻す。
// 生ポインタは Send ではないため、spawn_blocking に渡すための回避策。参照の生存は呼び出し側の
// element_guard が保証する。unsafe ブロックは macOS の C API（FFI）呼び出しのため。
fn try_ax_show_menu(element_ptr: usize, idx: usize) -> Option<ToolResult> {
    let element = element_ptr as AXUIElementRef;

    let role = unsafe { copy_string_attr(element, "AXRole") }.unwrap_or_default();
    let title = unsafe { copy_string_attr(element, "AXTitle") }.unwrap_or_default();

    let advertised = unsafe { copy_action_names(element) };

    // Only attempt the pure-AX AXShowMenu when the element actually advertises
    // it. Plain controls (NSButton, custom NSView click targets, most web
    // nodes) DON'T — calling AXShowMenu on them returns kAXErrorActionUnsupported
    // (-25206), which used to surface as a hard "AXShowMenu failed" error and
    // forced the agent onto raw pixels. Instead, resolve the element's on-screen
    // center and synthesize a REAL pixel right-click there — the same actuation
    // a user performs, delivered to backgrounded windows via the window-local
    // primitive. This makes "right-click element N" land on any element, not
    // just ones with a native context-menu AX action.
    // AX だけで行う AXShowMenu は、要素がそのアクションに対応すると明示して
    // いる場合にだけ試す。NSButton、独自の NSView でクリックを受ける領域、
    // 大半の Web ノードなどの通常のコントロールは対応していない。これらに AXShowMenu を
    // 呼ぶと kAXErrorActionUnsupported（-25206）が返り、かつては「AXShowMenu failed」で
    // 処理が止まり、エージェントはピクセル座標を直接指定する必要があった。代わりに要素の
    // 画面上の中心を求め、利用者が実際に行うのと同じ座標指定の右クリックを合成する。
    // バックグラウンドのウィンドウにはウィンドウ内座標を使う操作で届ける。これにより「要素 N を
    // 右クリック」は、AX のコンテキストメニューに対応する要素に限らず、どの要素にも届く。
    if advertised.iter().any(|a| a == "AXShowMenu") {
        let err = unsafe { perform_action(element, "AXShowMenu") };
        if err == kAXErrorSuccess {
            return Some(ToolResult::text(format!(
                "Shown menu for [{idx}] {role} \"{title}\" (AXShowMenu)."
            )));
        }
        return Some(super::ax_action_unconfirmed("AXShowMenu", Some(idx), err));
    }
    None
}

// 【補足】AXShowMenu 非対応要素のフォールバック。要素の画面上の中心座標を求め、
// ウィンドウ原点を引いてウィンドウ内座標（wx, wy）も計算し、バックグラウンドのウィンドウにも
// 届くウィンドウ内座標付きの CGEvent 右クリックを送る。
fn pixel_right_click_element(
    element_ptr: usize,
    idx: usize,
    pid: i32,
    wid: u32,
) -> anyhow::Result<String> {
    let element = element_ptr as AXUIElementRef;
    let role = unsafe { copy_string_attr(element, "AXRole") }.unwrap_or_default();
    let title = unsafe { copy_string_attr(element, "AXTitle") }.unwrap_or_default();

    // Pixel right-click at the element's screen-space center.
    // 要素の画面座標での中心を、ピクセル指定で右クリックする。
    let (cx, cy) =
        unsafe { crate::ax::bindings::element_screen_center(element) }.ok_or_else(|| {
            anyhow::anyhow!(
                "[{idx}] {role} \"{title}\" has no available AXShowMenu action and no resolvable \
             on-screen center for a pixel right-click. Pass x, y directly."
            )
        })?;
    let (wx, wy) = crate::windows::window_bounds_by_id(wid)
        .map(|b| (cx - b.x, cy - b.y))
        .unwrap_or((cx, cy));
    crate::input::mouse::right_click_at_xy_with_window_local(pid, cx, cy, wx, wy, wid, &[])?;
    Ok(format!(
        "Right-clicked [{idx}] {role} \"{title}\" at element center ({cx:.0}, {cy:.0}) \
         (pixel right-click; AXShowMenu was unavailable)."
    ))
}
