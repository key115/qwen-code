use async_trait::async_trait;
use cua_driver_contract::HotkeyInput;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
    tool_args::parse_typed_projection,
};
use libc;
use serde_json::Value;
use std::sync::Arc;

use crate::apps;
use crate::focus_guard;
use crate::window_change_detector::WindowChangeDetector;

use super::ToolState;

// 【補足】このファイルの役割: MCP ツール `hotkey`（キーの組み合わせ送信。例: cmd+c）の macOS 実装。
// AI エージェントが「コピー」「保存」などのショートカットを、対象アプリのウィンドウに送るために使う。
// 送信経路は delivery_mode で切り替わる:
// - background（既定）: ウィンドウを前面に出さず、PID 宛てにキーイベントを送る（ユーザーの作業を邪魔しない）。
// - foreground: 対象ウィンドウを一時的に前面に出して HID（実キーボード相当）で送り、終わったら元に戻す。
// - scope=desktop: pid/window_id なしで最前面アプリにグローバルに送る。
// 関連: menu_equivalent.rs（背景ではメニューショートカットが効かない問題の代替経路）、
// input/keyboard.rs（実際のキーイベント生成）、tools/mod.rs（登録と gate_background_window_action 等の共通処理）。
//
// 【補足】ToolState は複数ツールで共有する状態（要素キャッシュ等）。Arc は参照カウント付き共有ポインタで、
// 複数スレッドから同じ値を安全に共有するために使う（Java ではオブジェクト参照の共有に相当）。
pub struct HotkeyTool {
    state: Arc<ToolState>,
}

impl HotkeyTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "hotkey".into(),
        description:
            "Press a key combination — e.g. `[\"cmd\", \"c\"]` for Copy, \
             `[\"cmd\", \"shift\", \"4\"]` for screenshot selection. Follows the same \
             `delivery_mode` ladder as click/type_text — it does NOT raise the \
             window by default:\n\
             • `background` (default): post the combo to the target pid WITHOUT \
               fronting or raising it — uses the macOS 14+ auth-message envelope so \
               Chromium/Electron accept it as trusted live input. With an AX target, \
               focus that exact element first. No top-level focus steal. \
               `window_id` here only targets the combo; it does not raise.\n\
             • `foreground`: briefly front the window (NSMenu path, < 1 ms via \
               SLPSSetFrontProcessWithOptions) so native menu key-equivalents \
               (Cmd+Z, Cmd+W) dispatch, then restore the prior frontmost — the \
               explicit escalation for menu-bar shortcuts on non-Chromium apps that \
               ignore a background combo. With an AX target or x,y, the focused field \
               receives the chord through the foreground HID queue (needed by native \
               Chromium fields such as the omnibox). Requires window_id.\n\n\
             A combo is never driver-verifiable (no read-back) → effect:\"unverifiable\"; \
             confirm via screenshot. NOTE: a keyboard combo does NOT focus a text \
             field — to type into a backgrounded Electron input, establish real \
             renderer focus with a PIXEL click first, then `type_text`. If an app only \
             accepts paste, call `clipboard_write`, then `clipboard_read` and verify its \
             types (and text when applicable) before selecting or replacing editor content; \
             only then send Cmd+V.\n\n\
             Recognized modifiers: cmd/command/meta/super, shift, option/alt, ctrl/control, fn. \
             Non-modifier keys use the same vocabulary as `press_key`. Order: \
             modifiers first, one non-modifier last."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            "required": ["keys"],
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "pid": { "type": "integer", "description": "Target process ID." },
                "keys": {
                    "type": "array",
                    "items": { "type": "string" },
                    "minItems": 2,
                    "description": "Modifier(s) and one non-modifier key, e.g. [\"cmd\", \"c\"]."
                },
                "x": { "type": "number", "description": "Screenshot-pixel X — the element px action form: pixel-click there to focus, then send the combo (so e.g. Cmd+V pastes into that field). Pass with y. Use for Chromium/Electron surfaces the background combo can't reach." },
                "y": { "type": "number", "description": "Screenshot-pixel Y (see x)." },
                "window_id": {
                    "type": "integer",
                    "description": "Target window. Required for delivery_mode:\"foreground\" (the NSMenu activation needs a window). Does NOT itself raise the window — raising is gated on delivery_mode."
                },
                "element_index": cua_driver_core::tool_schema::element_index_schema(),
                "element_token": cua_driver_core::tool_schema::element_token_schema(),
                "snapshot_id": cua_driver_core::tool_schema::snapshot_id_schema(),
                "scope": { "type": "string", "enum": ["window", "desktop"], "default": "window", "description": "Use desktop with no pid/window_id to send the chord to the frontmost application." },
                "delivery_mode": cua_driver_core::tool_schema::delivery_mode_schema()
            },
            "additionalProperties": false
        }),
        read_only: false,
        destructive: true,
        idempotent: false,
        open_world: true,
    })
}

/// Modifier key names — split the keys array into modifiers + base key.
///
/// 修飾キーの名前。keys 配列を修飾キーと基本キーに分ける。
fn is_modifier(k: &str) -> bool {
    matches!(
        k.to_lowercase().as_str(),
        "cmd"
            | "command"
            | "meta"
            | "super"
            | "shift"
            | "option"
            | "alt"
            | "ctrl"
            | "control"
            | "fn"
    )
}

// 【補足】keys 配列を（基本キー, 修飾キー列）に分ける。基本キー（修飾キー以外）がちょうど 1 つでなければエラー。
// 例: ["cmd", "shift", "o"] → ("o", ["cmd", "shift"])。`partition` は条件で 2 つの Vec に振り分ける。
fn split_hotkey(keys: &[String]) -> Result<(String, Vec<String>), &'static str> {
    let (modifiers, base_keys): (Vec<_>, Vec<_>) =
        keys.iter().cloned().partition(|key| is_modifier(key));
    if base_keys.len() != 1 {
        return Err("keys must contain exactly one non-modifier key; recognized modifiers: cmd/command/meta/super, shift, option/alt, ctrl/control, fn");
    }
    Ok((base_keys[0].clone(), modifiers))
}

// 【補足】要素（element_index 指定時）にフォーカスを移してから送信するまでの待ち上限と確認間隔。
const HOTKEY_FOCUS_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(200);
const HOTKEY_FOCUS_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(10);

// 【補足】AX 要素にフォーカスを設定し、本当にフォーカスされたか読み戻して確認するまで最大 200ms 繰り返す。
// 確認せずに送ると、キー入力が別のコントロールに届いてしまう恐れがあるため。
fn focus_hotkey_element(pid: i32, element_ptr: usize) -> anyhow::Result<()> {
    let deadline = std::time::Instant::now() + HOTKEY_FOCUS_TIMEOUT;
    loop {
        crate::input::ax_actions::focus_element(element_ptr)?;
        if crate::input::ax_actions::is_element_focused(pid, element_ptr) {
            return Ok(());
        }
        if std::time::Instant::now() >= deadline {
            anyhow::bail!("requested hotkey element did not become focused");
        }
        std::thread::sleep(HOTKEY_FOCUS_POLL_INTERVAL);
    }
}

// 【補足】対象が「画面共有（Screen Sharing）」アプリで修飾キー付きの場合、foreground + window_id 以外は拒否する。
// 画面共有はバックグラウンドの PID 宛てイベントから修飾キーの状態を転送しないため、cmd+c が単なる c として
// リモート側に届くような誤操作を防ぐ（安全側に倒す = fail closed）。拒否しない場合は None。
fn screen_sharing_modifier_delivery_error(
    is_screen_sharing: bool,
    has_modifiers: bool,
    foreground: bool,
    window_id: Option<u32>,
) -> Option<ToolResult> {
    if !is_screen_sharing || !has_modifiers || (foreground && window_id.is_some()) {
        return None;
    }
    Some(
        ToolResult::error(
            "Screen Sharing modifier hotkeys require delivery_mode:\"foreground\" and window_id \
             so Cua Driver can deliver physical modifier transitions safely.",
        )
        .with_structured(serde_json::json!({
            "code": "SCREEN_SHARING_REQUIRES_FOREGROUND_HID",
            "effect": "refused",
            "escalation": {
                "recommended": "foreground",
                "reason": "Screen Sharing does not forward modifier state from background \
                           PID-routed base-key events.",
                "requires": ["window_id"]
            }
        })),
    )
}

#[async_trait]
impl Tool for HotkeyTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    // 【補足】ツール本体。大まかな流れ:
    // 1. scope=desktop なら最前面アプリへグローバル送信して終了。
    // 2. pid・keys を検証し、element_index/element_token/snapshot_id から対象要素を解決する。
    // 3. 画面共有の安全チェック、背景送信時の配送先検証（gate_background_window_action）。
    // 4. 背景かつネイティブアプリなら、メニューショートカットに該当するか調べ、該当すればメニューを直接実行。
    // 5. Web コンテンツ要素や x,y 指定なら、ピクセルクリックでフォーカスを確立。
    // 6. フォーカス変化を抑制しつつ（focus_guard）、foreground/background の経路でキーを送る。
    // 7. ウィンドウ変化を観測し、結果（効果は確認不能 = unverifiable）を返す。
    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        if args.opt_str("scope").as_deref() == Some("desktop")
            && args.get("pid").is_none()
            && args.get("window_id").is_none()
        {
            let input = match parse_typed_projection::<HotkeyInput>("hotkey", &args) {
                Ok(input) => input,
                Err(result) => return result,
            };
            let raw_keys = input.keys;
            if raw_keys.len() < 2 {
                return ToolResult::error("hotkey.keys must contain at least two keys.")
                    .with_structured(serde_json::json!({ "code": "invalid_arguments" }));
            }
            let (key, modifiers) = match split_hotkey(&raw_keys) {
                Ok(chord) => chord,
                Err(error) => return ToolResult::error(error),
            };
            let display = raw_keys.join("+");
            let result = tokio::task::spawn_blocking(move || {
                let modifier_refs: Vec<&str> = modifiers.iter().map(String::as_str).collect();
                crate::input::keyboard::press_key_global(&key, &modifier_refs)
            })
            .await;
            return match result {
                Ok(Ok(())) => ToolResult::text(format!("Pressed desktop hotkey {display}."))
                    .with_structured(serde_json::json!({
                        "scope": "desktop",
                        "path": "hid",
                        "effect": "unverifiable"
                    })),
                Ok(Err(error)) => ToolResult::error(format!("desktop hotkey failed: {error}")),
                Err(error) => ToolResult::error(format!("desktop hotkey task failed: {error}")),
            };
        }

        let pid = match args.require_i32("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };

        if args.get("keys").and_then(|v| v.as_array()).is_none() {
            return ToolResult::error("Missing required parameter: keys");
        }
        let raw_keys = args.str_array("keys");

        if raw_keys.is_empty() {
            return ToolResult::error("keys must be a non-empty array of strings.");
        }

        let (key, modifiers) = match split_hotkey(&raw_keys) {
            Ok(chord) => chord,
            Err(error) => return ToolResult::error(error),
        };
        let key_display = raw_keys.join("+");
        let element_token_arg = args.opt_str("element_token");
        let window_id_arg = args.opt_u64("window_id").map(|v| v as u32);
        let element_index_arg = args.opt_u64("element_index").map(|v| v as usize);
        let resolved = match cua_driver_core::element_token::resolve_element_args(
            pid,
            element_index_arg,
            element_token_arg.as_deref(),
            args.opt_str("snapshot_id").as_deref(),
            window_id_arg,
            "hotkey",
        ) {
            Ok(resolved) => resolved,
            Err(error) => return error,
        };
        let element_cache = crate::ax::cache::BoundElementCache::from_resolved(&resolved);
        let (element_index, window_id) = match resolved {
            cua_driver_core::element_token::ResolvedElement::None => (None, window_id_arg),
            cua_driver_core::element_token::ResolvedElement::Element {
                window_id,
                element_index,
                via_token: _,
                ..
            } => (Some(element_index), window_id),
        };
        // delivery_mode gates whether we raise: background (default) never fronts
        // the window — passing window_id only targets the combo. foreground is the
        // explicit NSMenu-activation rung for menu shortcuts that ignore a
        // background combo (matches click/type_text).
        // ウィンドウを前面に出すかどうかは delivery_mode で決まる。既定の background では
        // ウィンドウを前面に出さず、window_id はキーの組み合わせを送る先だけを指定する。
        // foreground は、バックグラウンドでは反応しないメニューショートカット用に NSMenu を
        // アクティブにする明示的な経路で、click や type_text と同様である。
        let delivery_mode = super::DeliveryMode::parse(args.opt_str("delivery_mode").as_deref());
        let fg = delivery_mode.is_foreground();
        let px = args.get("x").and_then(|value| value.as_f64());
        let py = args.get("y").and_then(|value| value.as_f64());
        if let Err(error) = validate_target_coordinates(px, py, element_index.is_some()) {
            return ToolResult::error(error);
        }

        let element_guard = if let (Some(index), Some(window_id)) = (element_index, window_id) {
            match element_cache.get_element_retained(pid, window_id, index) {
                Some(guard) => Some(guard),
                None => {
                    return ToolResult::error(format!(
                        "Element index {index} not found. Call get_window_state first."
                    ));
                }
            }
        } else {
            None
        };
        let element_ptr = element_guard.as_ref().map(|guard| guard.as_ptr());

        let screen_sharing_target = crate::input::keyboard::is_screen_sharing_pid(pid);
        if let Some(error) = screen_sharing_modifier_delivery_error(
            screen_sharing_target,
            !modifiers.is_empty(),
            fg,
            window_id,
        ) {
            return error;
        }

        // ── Exact-target background gate (macOS background input v1) ──
        // A window-addressed background combo is process-scoped transport: it
        // must prove exact delivery to the requested window (fresh AXWindows
        // membership, not minimized/hidden, no competing same-pid keyboard
        // destination) BEFORE anything is sent — including the px focus
        // click. delivery_mode:"foreground" stays the caller's explicit last
        // resort and is not gated here.
        // バックグラウンド入力で配送先ウィンドウを確認する（macOS バックグラウンド入力 v1）。
        // ウィンドウ宛てに指定したキーの組み合わせも実際にはプロセス単位で送信される。
        // 座標指定のフォーカス用クリックを含め何かを送る前に、対象が現在の AXWindows に
        // 属し、最小化も非表示もされておらず、同じ PID に競合するキー入力先がないことを
        // 確認して、指定のウィンドウに届くことを確かめる。delivery_mode が「foreground」の
        // 場合は呼び出し元が明示的に選ぶ最後の手段であり、この判定の対象外となる。
        let _mutation_lease = if !fg {
            if let Some(wid) = window_id {
                match super::gate_background_window_action(
                    pid,
                    wid,
                    element_ptr,
                    cua_driver_core::background_input::BackgroundAction::GenericKey,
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

        // 【補足】背景送信・要素/座標指定なし・対象が最前面でない場合だけ、メニューショートカット代替経路を試す。
        // save は「cmd+s 単独」かを示し、menu_equivalent::run で Apple Events 保存に切り替えるのに使う。
        // ブラウザや Electron は独自にショートカットを処理するので native=false として除外する。
        if !fg && px.is_none() && element_ptr.is_none() && apps::frontmost_pid() != Some(pid) {
            if let (Some(wid), Some(combo)) = (
                window_id,
                super::menu_equivalent::Combo::parse(&modifiers, &key),
            ) {
                let save = key.eq_ignore_ascii_case("s")
                    && modifiers.len() == 1
                    && matches!(
                        modifiers[0].to_ascii_lowercase().as_str(),
                        "cmd" | "command" | "meta" | "super"
                    );
                let native = !crate::apps::bundle_id_for_pid(pid)
                    .as_deref()
                    .is_some_and(crate::browser::BrowserJs::supports)
                    && !crate::browser::electron_js::ElectronJs::is_electron(pid);
                // Modal panels handle their own shortcuts while the app menu is disabled.
                // アプリのメニューが無効な間、モーダルパネルはショートカットを自分で処理する。
                if native && !crate::ax::dialogs::dialog_window_ids(pid).contains(&wid) {
                    let result = tokio::task::spawn_blocking(move || {
                        super::menu_equivalent::find(pid, &combo)
                            .map(|item| super::menu_equivalent::run(pid, wid, item, save))
                    })
                    .await;
                    match result {
                        Ok(Some(result)) => return result,
                        Err(error) => {
                            return ToolResult::computer_use_error(
                                "menu_unavailable",
                                error.to_string(),
                                true,
                            )
                        }
                        _ => {}
                    }
                }
            }
        }

        // Web-content AX nodes can acknowledge AXFocused without moving the
        // renderer's real first responder. That makes a direct focus write an
        // unsafe oracle for Chromium/WebKit hotkeys: the following PID/HID
        // chord can still land on the renderer's remembered control. Resolve
        // the requested AX node's exact center and reuse the proven PX focus
        // ladder for web areas. The request remains snapshot-bound AX
        // targeting; only the focus transport falls back through a hit-test
        // and, on the explicit foreground rung, a real click when required.
        // Web コンテンツの AX ノードは、レンダラーの実際のファーストレスポンダーが変わらなくても
        // AXFocused の設定に成功することがある。そのため Chromium や WebKit のホットキーの
        // 対象を、フォーカス属性への書き込みだけで判定できない。続く PID または HID 宛てのキーの
        // 組み合わせが、レンダラーが記憶している別のコントロールに届く可能性がある。Web 領域では
        // 指定の AX ノードの中心を求め、実績のあるピクセル座標指定のフォーカス処理を再利用する。
        // 対象は引き続きスナップショットで指定した AX 要素で、フォーカスの移動方法だけがヒットテストに
        // 切り替わる。明示的に選んだフォアグラウンド経路では、必要に応じて実際にクリックする。
        let web_ax_focus_xy =
            if let (Some(ptr), Some(wid), Some(index)) = (element_ptr, window_id, element_index) {
                let is_web = tokio::task::spawn_blocking(move || {
                    super::type_text::target_in_web_area(pid, Some((ptr, Some(index))), Some(wid))
                })
                .await
                .unwrap_or(true);
                if is_web {
                    tokio::task::spawn_blocking(move || unsafe {
                        let (screen_x, screen_y) = crate::ax::bindings::element_screen_center(
                            ptr as crate::ax::bindings::AXUIElementRef,
                        )?;
                        let frame = super::px_frame::resolve_window_px_frame(wid).ok()?;
                        Some((
                            (screen_x - frame.bounds.x) * frame.scale,
                            (screen_y - frame.bounds.y) * frame.scale,
                        ))
                    })
                    .await
                    .unwrap_or(None)
                } else {
                    None
                }
            } else {
                None
            };

        // PX form, plus the web-content AX fallback above: focus the field
        // before sending the combo. Foreground delivery still needs to front
        // the target for the chord itself because the focus helper restores
        // the previous app before returning.
        // ピクセル座標の指定時と前述の Web コンテンツ向け AX 代替処理では、
        // キーの組み合わせを送る前にフィールドにフォーカスを移す。フォーカス用の
        // 補助関数は戻る前に元のアプリを復元するので、フォアグラウンド経路では
        // キーの組み合わせを送る時点で対象を再び前面に出す必要がある。
        let coordinate_focus = {
            let focus_xy = match ((px, py), web_ax_focus_xy) {
                ((Some(cx), Some(cy)), _) => Some((cx, cy)),
                ((None, None), Some(center)) => Some(center),
                _ => None,
            };
            if let Some((cx, cy)) = focus_xy {
                let from_zoom = args
                    .get("from_zoom")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if let Err(e) = super::focus_by_pixel(
                    &self.state,
                    pid,
                    window_id,
                    cx,
                    cy,
                    fg,
                    args.opt_str("session"),
                    args.opt_str("_session_id"),
                    from_zoom,
                    _mutation_lease.as_ref(),
                )
                .await
                {
                    return e;
                }
                true
            } else {
                false
            }
        };

        // ── Focus-suppression wrap (Swift WindowChangeDetector + FocusGuard) ──
        // The foreground HID guard owns activation and restoration; suppression
        // must not restore the prior app while the chord is still in flight.
        // フォーカス変化の抑制（Swift の WindowChangeDetector と FocusGuard）。
        // フォアグラウンド HID ガードが対象のアクティブ化と元の状態の復元を担当する。
        // キーの組み合わせを送信している途中で抑制処理が元のアプリに戻してはならない。
        let prior_front = apps::frontmost_pid();
        let foreground = fg && window_id.is_some();
        let snapshot = if foreground {
            WindowChangeDetector::snapshot_without_suppression(prior_front)
        } else {
            WindowChangeDetector::snapshot(prior_front)
        };

        // 【補足】with_focus_suppressed は、送信中に対象アプリが勝手に前面に出る（フォーカスを奪う）のを
        // 監視・抑制するラッパー。foreground 経路では自分で前面化するので抑制対象 pid を None にしている。
        // match のタプル (fg, coordinate_focus, window_id, element_ptr) で送信経路を選ぶ。
        let result = focus_guard::with_focus_suppressed(
            if foreground { None } else { Some(pid) },
            prior_front,
            "hotkey.CGEvent",
            || async move {
                tokio::task::spawn_blocking(move || {
                    let m: Vec<&str> = modifiers.iter().map(String::as_str).collect();
                    match (fg, coordinate_focus, window_id, element_ptr) {
                        // Native text-editing shortcuts need the same guarded HID
                        // delivery as renderer inputs. Brief NSMenu activation can
                        // lose Cmd+A when another app was frontmost. Hold the exact
                        // window through dispatch and restore only after it drains.
                        // ネイティブのテキスト編集ショートカットにも、レンダラーへの入力と
                        // 同じガード付き HID 配送が必要となる。別のアプリが最前面にあった場合、
                        // NSMenu を一時的にアクティブにするだけでは Cmd+A が届かないことがある。
                        // 送信中は指定のウィンドウを維持し、イベントが処理されてから元に戻す。
                        (true, _, Some(wid), _) => {
                            crate::input::skylight::with_foreground_hid_activation(
                                pid as libc::pid_t,
                                wid,
                                || {
                                    if !coordinate_focus {
                                        if let Some(ptr) = element_ptr {
                                            focus_hotkey_element(pid, ptr)?;
                                        }
                                    }
                                    if screen_sharing_target {
                                        // The remote input forwarder needs bare physical
                                        // transitions; ordinary apps also need base flags.
                                        // リモート入力の転送先には物理キーの押下と解放そのもの
                                        // が必要で、通常のアプリには基本フラグも必要となる。
                                        crate::input::keyboard::press_key_bare_global(&key, &m)
                                    } else {
                                        crate::input::keyboard::press_key_global(&key, &m)
                                    }
                                },
                            )?;
                            Ok(())
                        }
                        // background (default): auth-envelope post to the pid, no
                        // raise — even when window_id was supplied for targeting.
                        // 既定の background では認証用エンベロープを使って PID 宛てに送る。
                        // 対象指定用の window_id があってもウィンドウを前面に出さない。
                        (false, _, _, _) => {
                            if !coordinate_focus {
                                if let Some(ptr) = element_ptr {
                                    focus_hotkey_element(pid, ptr)?;
                                }
                            }
                            if let Some(wid) = window_id {
                                crate::input::skylight::prepare_background_keyboard(pid, wid)?;
                            }
                            let recipient =
                                if crate::input::keyboard::uses_application_keyboard_target(
                                    false, &m,
                                ) {
                                    pid
                                } else {
                                    unsafe {
                                        crate::ax::exact_target::keyboard_recipient_pid(
                                            pid,
                                            window_id,
                                            element_ptr,
                                        )
                                    }?
                                };
                            crate::input::keyboard::hotkey(recipient, &key, &m)
                        }
                        _ => crate::input::keyboard::hotkey(pid, &key, &m),
                    }
                })
                .await
            },
        )
        .await;

        let changes = super::finish_window_observation(snapshot, &args).await;

        match result {
            Ok(Ok(())) => {
                let label = if fg {
                    " (delivery_mode:foreground)"
                } else {
                    ""
                };
                // A combo is never read-back-verifiable. On the background rung,
                // point the agent at the foreground escalation for menu shortcuts
                // an app drops in the background — same contract as type_text.
                // キーの組み合わせは、結果を読み戻して確認できない。バックグラウンドで
                // アプリがメニューショートカットを受け付けない場合は、フォアグラウンド経路を
                // 明示的に選べることをエージェントに伝える。type_text と同じ取り決めである。
                let mut structured = serde_json::json!({
                    "path": if fg { "key_events_fg" } else { "key_events" },
                    "verified": false,
                    "effect": "unverifiable",
                });
                if !fg && window_id.is_some() {
                    structured["escalation"] = serde_json::json!({
                        "recommended": "foreground",
                        "reason": "a background combo didn't land? menu key-equivalents \
                                   often need the window fronted — re-call with \
                                   delivery_mode:\"foreground\". (To type into a field, \
                                   pixel-click to focus then type_text instead.)"
                    });
                }
                ToolResult::text(format!(
                    "Pressed {key_display} on pid {pid}{label}.{}",
                    changes.result_suffix()
                ))
                .with_structured(structured)
            }
            Ok(Err(e)) => ToolResult::error(format!("hotkey failed: {e}")),
            Err(e) => ToolResult::error(format!("Task error: {e}")),
        }
    }
}

// 【補足】x と y は両方指定するか両方省略すること、要素指定（element_index）と座標指定は同時に使えないことを検証する。
fn validate_target_coordinates(
    x: Option<f64>,
    y: Option<f64>,
    has_element: bool,
) -> Result<(), &'static str> {
    if x.is_some() != y.is_some() {
        return Err("Pass both x and y to hotkey, not just one coordinate.");
    }
    if has_element && (x.is_some() || y.is_some()) {
        return Err("Pass either element_index (ax) or x,y (px) to hotkey, not both.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト: cmd の別名（command/meta/super、大文字含む）が修飾キーとして扱われること、
    // 基本キーが 0 個・2 個以上・未知の語（typo）を含む場合は拒否されることを確認する。
    #[test]
    fn hotkey_aliases_preserve_command_and_reject_extra_base_keys() {
        for modifier in ["cmd", "command", "meta", "super", "Meta"] {
            let keys = vec![modifier.to_owned(), "shift".to_owned(), "o".to_owned()];
            assert_eq!(split_hotkey(&keys), Ok(("o".into(), keys[..2].to_vec())));
        }
        for keys in [vec!["cmd"], vec!["typo", "o"], vec!["cmd", "o", "f"]] {
            assert!(
                split_hotkey(&keys.into_iter().map(str::to_owned).collect::<Vec<_>>()).is_err()
            );
        }
    }

    // 【補足】テスト: 入力スキーマに element_index / element_token / snapshot_id があること（AX 要素指定に対応していること）。
    #[test]
    fn hotkey_contract_accepts_snapshot_bound_ax_targets() {
        let properties = def().input_schema["properties"]
            .as_object()
            .expect("hotkey properties");
        for field in ["element_index", "element_token", "snapshot_id"] {
            assert!(properties.contains_key(field), "missing {field} schema");
        }
    }

    // 【補足】テスト: validate_target_coordinates の組み合わせ規則（x/y は対で、要素指定とは排他）を網羅的に確認する。
    #[test]
    fn hotkey_target_coordinates_are_paired_and_exclusive_with_elements() {
        assert!(validate_target_coordinates(Some(1.0), None, false).is_err());
        assert!(validate_target_coordinates(None, Some(1.0), false).is_err());
        assert!(validate_target_coordinates(Some(1.0), Some(2.0), true).is_err());
        assert!(validate_target_coordinates(Some(1.0), None, true).is_err());
        assert!(validate_target_coordinates(None, None, true).is_ok());
        assert!(validate_target_coordinates(Some(1.0), Some(2.0), false).is_ok());
    }

    // 【補足】テスト: 画面共有アプリへの修飾キー付き送信は foreground + window_id が揃わない限り拒否され、
    // 構造化エラーに推奨エスカレーション（foreground と window_id）が入ること。揃えば/対象外なら None。
    #[test]
    fn screen_sharing_modifier_hotkeys_fail_closed_without_foreground_window() {
        for (foreground, window_id) in [(false, None), (false, Some(7)), (true, None)] {
            let result = screen_sharing_modifier_delivery_error(true, true, foreground, window_id)
                .expect("unsafe Screen Sharing modifier route must be refused");
            assert_eq!(result.is_error, Some(true));
            let structured = result.structured_content.unwrap();
            assert_eq!(structured["code"], "SCREEN_SHARING_REQUIRES_FOREGROUND_HID");
            assert_eq!(structured["effect"], "refused");
            assert_eq!(structured["escalation"]["recommended"], "foreground");
            assert_eq!(structured["escalation"]["requires"][0], "window_id");
        }
        assert!(screen_sharing_modifier_delivery_error(true, true, true, Some(7)).is_none());
        assert!(screen_sharing_modifier_delivery_error(true, false, false, None).is_none());
        assert!(screen_sharing_modifier_delivery_error(false, true, false, None).is_none());
    }
}
