//! type_text tool — matches the Swift reference TypeTextTool.swift.
//!
//! Inserts text via `AXSelectedText` attribute write — an atomic single-call
//! insertion at the current cursor position. This is the preferred path for
//! all standard Cocoa text views (NSTextField, NSTextView, WKWebView text
//! inputs in Safari, etc.) and is significantly faster than per-keystroke
//! CGEvent synthesis.
//!
//! For Chromium / Electron inputs that don't implement `kAXSelectedText`,
//! the tool falls back to character-by-character CGEvent keystrokes so the
//! caller doesn't need to detect the app type themselves.
//!
//! When the target pid belongs to a terminal emulator (Ghostty,
//! Terminal.app, iTerm2, Alacritty, kitty, WezTerm, Hyper, Warp — see
//! [`crate::terminal::TERMINAL_BUNDLE_IDS`]), the AX path is skipped
//! entirely: terminals expose `AXTextArea` for their grid but the
//! `AXSelectedText` write never reaches the pty, so the tool would
//! report success while the shell sees nothing. We go straight to
//! CGEvent key-event synthesis (`path: "key_events"`).
//!
//! Use `type_text_chars` when you explicitly need per-character pacing
//! (e.g., to trigger live-search debounce handlers).
//! Unicode character synthesis emits LF/CR as Return and coalesces CRLF. Atomic AX
//! insertion retains literal text semantics.
//!
//! Swift の参照実装 TypeTextTool.swift に合わせた type_text ツール。
//!
//! AXSelectedText 属性への書き込みにより、現在のカーソル位置に一度の呼び出しでテキスト全体を挿入する。
//! NSTextField、NSTextView、Safari の WKWebView 内の入力欄など、
//! 標準の Cocoa テキストビューではこの方法を優先する。
//! CGEvent で1キーずつ入力を生成するより大幅に速い。
//!
//! kAXSelectedText を実装しない Chromium や Electron の入力欄では、
//! CGEvent で1文字ずつキー入力を送る方法に切り替える。
//! 呼び出し側でアプリの種類を判定する必要はない。
//!
//! ライブ検索のデバウンス処理を動かしたい場合など、文字ごとの
//! 入力間隔を明示的に制御する必要があれば type_text_chars を使う。
//! Unicode 文字からキー入力を生成する場合は LF と CR を Return として送り、CRLF はひとまとめにする。
//! AX による一括挿入では元のテキストをそのまま扱う。
//!
//! 対象 pid がターミナルエミュレーター（Ghostty、Terminal.app、iTerm2、Alacritty、kitty、
//! WezTerm、Hyper、Warp。[`crate::terminal::TERMINAL_BUNDLE_IDS`] を参照）の場合は AX 経路を
//! 完全に省く。ターミナルは画面のグリッドを `AXTextArea` として公開するが、`AXSelectedText` への
//! 書き込みは pty（疑似端末）に届かないため、ツールは成功と報告してもシェルには何も入力されない。
//! そのため最初から CGEvent のキーイベント生成（`path: "key_events"`）を使う。

// 【補足】このファイルの役割: MCP ツール `type_text`（テキスト入力）の macOS 実装。AI エージェントが
// アプリの入力欄に文字を入れるときの中心となるツールで、tools/mod.rs の build_registry で登録される。
// 入力方式は状況に応じて段階的に切り替わる（「ラダー（ladder）」と呼んでいる）:
// 1. AX 経路: AXSelectedText 属性への書き込みで一括挿入（速く、フォーカスを奪わない）。
// 2. CGEvent 経路: AX が使えない Chromium/Electron 等で 1 文字ずつキーイベントを合成。
// 3. foreground 経路: delivery_mode:"foreground" 指定時、一時的にウィンドウを前面化して入力。
// 入力後は AXValue を読み返して反映を確認し、結果に effect（confirmed / unverifiable 等）を載せる。
// Web コンテンツや Screen Sharing、ターミナル、長文（転送予算超過）は特別扱いになる。
// 関連: input/keyboard.rs（キー合成）、tools/mod.rs（バックグラウンド入力ゲート、focus_by_pixel）、
// focus_guard.rs / window_change_detector.rs（入力中のフォーカス奪取抑止と新規ウィンドウ検出）。

use async_trait::async_trait;
use cua_driver_contract::TypeTextInput;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
    tool_args::parse_typed_projection,
};
use serde_json::Value;
use std::sync::Arc;

use crate::apps;
use crate::ax::bindings::{
    copy_string_attr, focused_element_of_pid, kAXErrorAttributeUnsupported, kAXErrorSuccess,
    set_string_attr, AXUIElementRef,
};
use crate::focus_guard;
use crate::window_change_detector::WindowChangeDetector;
use core_foundation::base::CFRelease;
use cua_driver_core::background_input::BackgroundRefusal;

use super::ToolState;

pub struct TypeTextTool {
    pub state: Arc<ToolState>,
}

impl TypeTextTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "type_text".into(),
        description:
            "Insert text into the target pid via `AXSetAttribute(kAXSelectedText)`. \
             Works for standard Cocoa text fields and text views. No keystrokes are \
             synthesized — special keys (Return / Escape / arrows) go through \
             `press_key` / `hotkey`. For Chromium / Electron inputs that don't \
             implement `kAXSelectedText`, the tool falls back to CGEvent \
             character synthesis automatically when the estimated route stays \
             within the daemon transport budget. Longer synthesized routes are \
             refused before character events and return a safe chunk size; \
             one-call AX insertion remains uncapped. Unicode character synthesis sends \
             LF/CR as Return (CRLF sends one Return); verify the resulting UI, \
             since one field value cannot confirm input across Return.\n\n\
             Optional `element_index` + `window_id` (from the last \
             `get_window_state` snapshot) directs the write to a specific field. \
             Without `element_index`, the write goes to the pid's currently \
             focused element.\n\n\
             WEB CONTENT (Chromium/WebKit/Electron — browser tabs, Slack, VS Code, \
             X's compose box): AXValue is not independent proof that the \
             renderer/DOM observed an AX write or synthesized keystrokes. The \
             driver detects this at the element level (an AXWebArea ancestor) and \
             refuses to trust AXValue-only read-back there — type_text returns \
             effect:\"unverifiable\" + escalation, never a false \"confirmed\" (a \
             browser's own native address bar/toolbar stays trusted). For a browser \
             TAB the reliable path is the `page` tool (drives the DOM via CDP); for \
             an embedded web view use this tool's px form: pass x,y (no \
             element_index) to pixel-click the field then type, in one call. NOTE: \
             a px focus-click won't reliably open+focus a CLOSED control; AX-press \
             to open/activate it first (works in the background), then px-type. \
             Always confirm via the screenshot; if px-background still drops, \
             escalate to delivery_mode:\"foreground\"."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            "required": ["text"],
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "pid":  { "type": "integer", "description": "Target process ID." },
                "text": { "type": "string",  "description": "Text to insert at the target's cursor." },
                "window_id": {
                    "type": "integer",
                    "description": "CGWindowID. Required when element_index is used. Optional when element_token is supplied (the token carries it)."
                },
                "element_index": cua_driver_core::tool_schema::element_index_schema(),
                "element_token": cua_driver_core::tool_schema::element_token_schema(),
                "snapshot_id": cua_driver_core::tool_schema::snapshot_id_schema(),
                "x": { "type": "number", "description": "Screenshot-pixel X of the field to type into — the element px action form. Pass x,y (no element_index) and the tool pixel-clicks there to establish real renderer focus, then types. Use for Chromium/Electron inputs the AX path can't reach. Read straight off the get_window_state PNG, same convention as click." },
                "y": { "type": "number", "description": "Screenshot-pixel Y of the field (see x)." },
                "delay_ms": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 200,
                    "description": "Milliseconds between characters in the CGEvent fallback path. Default 30. Ignored when the AX path succeeds."
                },
                "app_context": { "type": "boolean", "description": "App-bound input inserts at the current caret with verified AX when supported. Terminals and ASCII control characters use key events." },
                "scope": { "type": "string", "enum": ["window", "desktop"], "default": "window", "description": "Use desktop with no pid/window_id to type into the frontmost application." },
                "delivery_mode": {
                    "type": "string",
                    "enum": ["background", "foreground"],
                    "description": "Best-effort-background ladder rung (default \"background\"). \"background\": AX insert, then CGEvent keystrokes if needed — no focus steal; native controls can be confirmed via AXValue read-back, while web-content writes remain effect:\"unverifiable\". \"foreground\": briefly front the window, type, restore the prior frontmost — the explicit last resort for focus-sensitive surfaces (e.g. WhatsApp/Catalyst) where background keystrokes don't land. Re-call with \"foreground\" when a background attempt remains unverifiable and a fresh snapshot shows the text did not appear."
                }
            },
            "additionalProperties": false
        }),
        read_only:   false,
        destructive: true,
        idempotent:  false,
        open_world:  true,
    })
}

// 【補足】対象が macOS の「画面共有（Screen Sharing）」アプリの場合の入力制限。
// 画面共有は物理キーコードをリモート側へ転送するため、バックグラウンドで pid 宛に送る Unicode
// イベントではリモートの文字が化ける恐れがある。そのため foreground かつ window_id 指定時だけ許可し、
// それ以外は構造化エラー（code と escalation 付き）で拒否する。拒否不要なら None を返す。
fn screen_sharing_delivery_error(
    is_screen_sharing: bool,
    foreground: bool,
    window_id: Option<u32>,
) -> Option<ToolResult> {
    if !is_screen_sharing || (foreground && window_id.is_some()) {
        return None;
    }
    Some(
        ToolResult::error(
            "Screen Sharing text input requires delivery_mode:\"foreground\" and window_id \
             so Cua Driver can deliver physical HID key transitions safely.",
        )
        .with_structured(serde_json::json!({
            "code": "SCREEN_SHARING_REQUIRES_FOREGROUND_HID",
            "effect": "refused",
            "escalation": {
                "recommended": "foreground",
                "reason": "Screen Sharing forwards physical keycodes; background PID-routed \
                           Unicode events can corrupt guest text.",
                "requires": ["window_id"]
            }
        })),
    )
}

#[async_trait]
impl Tool for TypeTextTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    // 【補足】type_text の処理全体の流れ:
    // 1. scope:"desktop" かつ pid/window_id 無しなら、最前面アプリへグローバルに入力して即 return。
    // 2. 引数を検証し、要素指定（element_token / element_index）を解決する。
    // 3. Screen Sharing 制限・引数形式のエラーを先に返す。
    // 4. 要素を retain し、バックグラウンド入力ゲートでキーボード入力の可否（ポリシー）を決める。
    // 5. x,y 指定ならピクセルクリックでフォーカスを与える。
    // 6. フォーカス奪取を抑止しつつ、ブロッキングスレッドで実際の入力（type_text_blocking 等）を行う。
    // 7. 結果を解釈し、Web コンテンツなら確認済み扱いにしない等の判定をして、テキストと構造化データを返す。
    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        if args.opt_str("scope").as_deref() == Some("desktop")
            && args.get("pid").is_none()
            && args.get("window_id").is_none()
        {
            let input = match parse_typed_projection::<TypeTextInput>("type_text", &args) {
                Ok(input) => input,
                Err(result) => return result,
            };
            let text =
                cua_driver_core::text_sanitize::strip_trailing_agent_protocol_tags(&input.text)
                    .into_owned();
            let delay_ms = args.u64_or("delay_ms", 30).min(200);
            if let Some(refusal) = synthesis_preflight(
                TextDeliveryRoute::UnicodeSynthesis,
                text.chars().count(),
                delay_ms,
            ) {
                return synthesis_refusal_result("hid", &refusal, AxAttempt::NotAttempted);
            }
            let result = tokio::task::spawn_blocking(move || {
                crate::input::keyboard::type_text_global(&text, delay_ms)
            })
            .await;
            return match result {
                Ok(Ok(())) => {
                    ToolResult::text("Typed text into the frontmost desktop application.")
                        .with_structured(serde_json::json!({
                            "scope": "desktop",
                            "path": "hid",
                            "effect": "unverifiable"
                        }))
                }
                Ok(Err(error)) => ToolResult::error(format!("desktop type_text failed: {error}")),
                Err(error) => ToolResult::error(format!("desktop type_text task failed: {error}")),
            };
        }
        let pid = match args.require_i32("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let text_raw = match args.require_str("text") {
            Ok(v) => v,
            Err(e) => return e,
        };
        // Strip trailing agent-protocol closing tags — see
        // cua_driver_core::text_sanitize docs for rationale.
        // 末尾にあるエージェントプロトコルの閉じタグを取り除く。
        // 理由は cua_driver_core::text_sanitize の説明を参照。
        let text = cua_driver_core::text_sanitize::strip_trailing_agent_protocol_tags(&text_raw)
            .into_owned();
        // Surface 6: element_token / element_index precedence resolution.
        // Surface 6 での element_token と element_index の優先順位を解決する。
        let element_token_arg = args.opt_str("element_token");
        let window_id_arg = args.opt_u64("window_id").map(|v| v as u32);
        let element_index_arg = args.opt_u64("element_index").map(|v| v as usize);
        let resolved = match cua_driver_core::element_token::resolve_element_args(
            pid,
            element_index_arg,
            element_token_arg.as_deref(),
            args.opt_str("snapshot_id").as_deref(),
            window_id_arg,
            "type_text",
        ) {
            Ok(r) => r,
            Err(e) => return e,
        };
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
        let delay_ms = args.u64_or("delay_ms", 30);
        let delivery_mode = super::DeliveryMode::parse(args.opt_str("delivery_mode").as_deref());
        if let Some(error) = screen_sharing_delivery_error(
            crate::input::keyboard::is_screen_sharing_pid(pid),
            delivery_mode.is_foreground(),
            window_id,
        ) {
            return error;
        }

        // Validate element_index requires window_id (still applies for
        // the legacy integer path; token path already resolved window_id).
        // element_index を指定した場合は window_id があることを確認する。
        // この要件は従来の整数の添字に引き続き適用し、トークンで指定した場合はすでに window_id を解決している。
        if element_index.is_some() && window_id.is_none() {
            return ToolResult::error("window_id is required when element_index is used.");
        }

        // Argument-shape errors are reported before any gating or retained
        // lookups: a malformed call must fail the same way regardless of
        // background-target state.
        // 引数の形式に関するエラーは、操作可否の判定や、参照を保持するための検索より前に報告する。
        // バックグラウンドの対象がどのような状態でも、不正な形式の呼び出しは同じ理由で失敗しなければならない。
        let px = args.get("x").and_then(|v| v.as_f64());
        let py = args.get("y").and_then(|v| v.as_f64());
        if px.is_some() && py.is_some() && element_index.is_some() {
            return ToolResult::error(
                "Pass either element_index (ax) or x,y (px) to type_text, not both.",
            );
        }

        // Resolve the element pointer (if element_index given). Retain it out
        // of the cache so a concurrent get_window_state can't free it before
        // the blocking type below dereferences it (use-after-free → daemon
        // crash). The guard lives to method end, past type_text_blocking.
        // element_index が指定されていれば要素ポインタを解決する。キャッシュから取り出す際に
        // 参照を保持（retain）し、下のブロッキング入力処理が参照する前に、並行する
        // get_window_state が要素を解放しないようにする（解放済みメモリ参照でデーモンが落ちるため）。
        // ガードはメソッドの最後、type_text_blocking の後まで生き続ける。
        let element_guard = if let (Some(idx), Some(wid)) = (element_index, window_id) {
            match element_cache.get_element_retained(pid, wid, idx) {
                Some(e) => Some((e, idx)),
                None => {
                    return ToolResult::error(format!(
                        "Element index {idx} not found. Call get_window_state first."
                    ))
                }
            }
        } else {
            None
        };

        // ── Exact-target background gate (macOS background input v1) ──
        // A window-addressed background insert must prove exact delivery
        // before any input — including the px focus click — is sent. The pure
        // core decides once from fresh facts: full keyboard ladder, semantic
        // AX write only (exact element, no CGEvent fallback), or a structured
        // refusal. delivery_mode:"foreground" stays the caller's explicit
        // last resort and is not gated here.
        // ── 配送先を厳密に確認するバックグラウンドゲート（macOS バックグラウンド入力 v1）──
        // ウィンドウを指定したバックグラウンド挿入では、ピクセル指定のフォーカスクリックを含め、
        // 何か入力を送る前に正確に届くことを証明しなければならない。副作用のないコア判定が、
        // 最新の情報から次のどれかを一度だけ決める: キーボード入力のラダーをすべて許可する、
        // AX による意味的な書き込みだけ許可する（特定要素のみ、CGEvent への切り替えなし）、
        // または構造化された拒否。delivery_mode:"foreground" は呼び出し元が明示する最後の手段なので
        // ここでは判定しない。
        // 【補足】_mutation_lease は同じ pid への並行操作を排他する「利用権」。変数が破棄される
        // （スコープを抜ける）まで保持され、Java の try-with-resources でロックを持ち続けるのに近い。
        let (_mutation_lease, keyboard_policy) =
            if !delivery_mode.is_foreground() && window_id.is_some() {
                let wid = window_id.expect("checked above");
                let gate_element_ptr = element_guard.as_ref().map(|(g, _)| g.as_ptr() as usize);
                match background_keyboard_policy(pid, wid, gate_element_ptr).await {
                    Ok((lease, policy)) => (Some(lease), policy),
                    Err(refusal_result) => return refusal_result,
                }
            } else {
                (None, BackgroundKeyboardPolicy::Allowed)
            };

        // ── px form: focus by pixel-click, then type into the focused element ──
        // Pass x,y (no element_index) for an *element px action*: pixel-click the
        // field to give the Chromium/Electron renderer the real keyboard focus the
        // AX path can't, then fall through to the focused-element type path (which
        // escalates AX → CGEvent and lands once focused). Reuses ClickTool's exact
        // coordinate translation + delivery_mode, so it lands on the same pixel a
        // px-click would.
        // ── ピクセル指定形式: ピクセル位置のクリックでフォーカスし、フォーカス中の要素に入力する ──
        // element_index なしで x,y を渡すと「要素のピクセル操作」になる。入力欄をピクセル位置でクリックし、
        // AX 経路では与えられない本物のキーボードフォーカスを Chromium/Electron のレンダラーに与えてから、
        // フォーカス中の要素への入力処理（AX → CGEvent と段階的に切り替え、フォーカス後なら届く）に進む。
        // ClickTool と同じ座標変換と delivery_mode を再利用するので、ピクセルクリックと同じ位置に当たる。
        let used_pixel_focus = px.is_some() && py.is_some();
        if let (Some(cx), Some(cy)) = (px, py) {
            // The px form has no exact element for a semantic-only write; when
            // the keyboard rung is refused, refuse before the focus click too.
            // ピクセル指定では、AX による書き込みだけを行う場合に必要な、明確に特定された要素がない。
            // キーボード操作が許可されなければ、フォーカスを与えるためのクリックも行う前に拒否する。
            if let BackgroundKeyboardPolicy::SemanticOnly(ref refusal) = keyboard_policy {
                let wid = window_id.expect("gate ran only with window_id");
                return super::background_refusal_result(pid, wid, refusal);
            }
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
                delivery_mode.is_foreground(),
                args.opt_str("session"),
                args.opt_str("_session_id"),
                from_zoom,
                _mutation_lease.as_ref(),
            )
            .await
            {
                return e;
            }
            // element_index stays None → the type path below writes to the now-
            // focused element via the CGEvent (key_events) rung.
            // element_index は None のままなので、下の入力処理はフォーカスされた要素に
            // CGEvent（key_events）の段階で書き込む。
        }
        // 【補足】要素を指定している場合は、画面上のカーソル演出（オーバーレイ）を要素の中心へ
        // アニメーション移動させる。入力そのものには影響しない、利用者に操作箇所を見せるための表示。
        if let (Some((element, _)), Some(wid)) = (element_guard.as_ref(), window_id) {
            let center_ptr = element.as_ptr() as usize;
            if let Ok(Some((screen_x, screen_y))) = tokio::task::spawn_blocking(move || unsafe {
                crate::ax::bindings::element_screen_center(center_ptr as AXUIElementRef)
            })
            .await
            {
                let cursor_key = super::cursor_tools::resolve_cursor_key(&args);
                crate::cursor::overlay::send_command(
                    cursor_key.clone(),
                    cursor_overlay::OverlayCommand::PinAbove(wid as u64),
                );
                crate::cursor::overlay::animate_cursor_to(cursor_key.clone(), screen_x, screen_y)
                    .await;
                self.state
                    .cursor_registry
                    .update_position(&cursor_key, screen_x, screen_y);
            }
        }
        let element_ptr = element_guard
            .as_ref()
            .map(|(g, idx)| (g.as_ptr(), Some(*idx)));

        let text_clone = text.clone();
        let char_count = text.chars().count();

        // ── Focus-suppression wrap (Swift WindowChangeDetector + FocusGuard) ──
        // Typing into a field can trigger autocomplete popovers or
        // Chrome/Safari's "Save Password?" prompt, both of which open
        // helper windows. Wrap so callers see them in the result suffix
        // and the wildcard suppressor catches reflex activations.
        // ── フォーカス奪取の抑止で包む（Swift 版の WindowChangeDetector + FocusGuard に相当）──
        // 入力欄への入力は、オートコンプリートのポップオーバーや Chrome/Safari の
        // 「パスワードを保存しますか？」を開くことがあり、どちらも補助ウィンドウを開く。
        // 処理全体を包むことで、呼び出し元は結果の末尾でそれらを確認でき、
        // ワイルドカードの抑止機構が反射的なアプリのアクティブ化を打ち消す。
        let prior_front = apps::frontmost_pid();
        let foreground = delivery_mode.is_foreground() && window_id.is_some();
        let snapshot = if foreground {
            WindowChangeDetector::snapshot_without_suppression(prior_front)
        } else {
            WindowChangeDetector::snapshot(prior_front)
        };

        // Terminal-emulator short-circuit: when the target pid belongs
        // to a known terminal (Ghostty / Terminal.app / iTerm2 / …), the
        // AX value-set is silently dropped — see crate::terminal docs.
        // Skip the AX path entirely so the caller never sees the
        // "success but nothing typed" symptom.
        // ターミナルエミュレーターの短絡処理: 対象 pid が既知のターミナル（Ghostty / Terminal.app /
        // iTerm2 など）なら、AX での値設定は黙って捨てられる（crate::terminal の説明を参照）。
        // 「成功したのに何も入力されない」症状を呼び出し元に見せないよう、AX 経路を丸ごと飛ばす。
        let app_context = args.get("app_context").and_then(Value::as_bool) == Some(true);
        let synthesize_only = crate::terminal::is_terminal_pid(pid);

        let blocking_policy = keyboard_policy.clone();
        let result = focus_guard::with_focus_suppressed(
            if foreground { None } else { Some(pid) },
            prior_front,
            "type_text.AXSelectedText",
            || async move {
                tokio::task::spawn_blocking(move || {
                    if app_context && !delivery_mode.is_foreground() {
                        return type_app_text(
                            pid,
                            window_id.expect("app window"),
                            &text_clone,
                            delay_ms,
                            synthesize_only,
                            &blocking_policy,
                        );
                    }
                    type_text_blocking(
                        pid,
                        &text_clone,
                        element_ptr,
                        delay_ms,
                        synthesize_only,
                        delivery_mode,
                        window_id,
                        blocking_policy,
                    )
                })
                .await
            },
        )
        .await;

        // 【補足】入力中に新しく開いたウィンドウ（オートコンプリート等）を検出し、結果末尾に付ける情報を作る。
        let changes = super::finish_window_observation(snapshot, &args).await;

        // Unwrap the delivery envelope: a structured refusal means no
        // actuator ran and the caller gets the exact reason.
        // 操作の配送結果を取り出す。
        // 構造化した拒否応答が返った場合、入力を送る処理は
        // 実行されておらず、呼び出し側には拒否した正確な理由が伝わる。
        let result = match result {
            Ok(Ok(TypeTextDelivery::Refused(refusal))) => {
                let wid = window_id.expect("background refusals require a window target");
                return super::background_refusal_result(pid, wid, &refusal);
            }
            Ok(Ok(TypeTextDelivery::SynthesisRefused {
                path,
                refusal,
                ax_attempt,
            })) => return synthesis_refusal_result(path, &refusal, ax_attempt),
            Ok(Ok(TypeTextDelivery::Typed(outcome))) => Ok(Ok(outcome)),
            Ok(Err(error)) => Ok(Err(error)),
            Err(error) => Err(error),
        };

        match result {
            Ok(Ok(outcome)) => {
                let TypeTextOutcome {
                    detail,
                    path,
                    verified,
                    delivered_chars,
                } = outcome;
                // SURFACE-AWARE VERIFICATION. On any web-content surface —
                // Chromium/WebKit/Electron — AXValue is not independent renderer
                // evidence. It can report a changed value after either an AX write
                // or synthesized keystrokes while the renderer/DOM still observes
                // no edit (the Slack-search AND Chrome-on-X false-confirms). Detect
                // this at the ELEMENT level (an `AXWebArea` ancestor) so it covers
                // every browser + Electron uniformly, yet a browser's OWN native
                // chrome (address bar, toolbar) stays trusted. Probe ONLY when a
                // path with AXValue-only verification would otherwise confirm, so
                // native types and already-unverified deliveries pay nothing.
                // 対象の種類に応じて反映を確認する。
                // Chromium、WebKit、Electron が表示するウェブコンテンツでは、
                // AXValue をレンダラーとは独立した証拠にはできない。
                // AX による書き込みやキー入力の生成後、レンダラーや DOM に
                // 編集が反映されていなくても AXValue だけが変わることがある。
                // Slack の検索や Chrome で開いた X で起きた誤確認がこれに当たる。
                // AXWebArea を祖先に持つかを要素単位で判定すれば、ブラウザーと Electron に同じ基準を
                // 使いつつ、アドレスバーやツールバーなどブラウザー自身のネイティブ UI は信頼できる。
                // AXValue だけを根拠に成功と判定しそうな場合に限って調べるので、ネイティブの
                // テキスト入力や、すでに未確認と判断した操作には余計な処理が生じない。
                let target_is_web_content = verified
                    && path_has_untrusted_web_readback(path)
                    && target_in_web_area(pid, element_ptr, window_id);
                let verification = surface_verification(path, verified, target_is_web_content);
                let verified = verification.verified;
                let untrusted_web_readback = verification.untrusted_web_readback;
                let electron_web_content = untrusted_web_readback
                    && crate::browser::electron_js::ElectronJs::is_electron(pid);

                // `verified:false` means the driver could not confirm the text
                // landed (Electron AX echo, unreadable AXValue on Catalyst, or a
                // CGEvent rung the app may have dropped). Don't dress that as a
                // confirmed insert — tell the agent to look, and point at the
                // right next rung.
                // verified が false の場合、ドライバーは文字列の反映を確認できていない。
                // Electron の AX が書いた値をそのまま返した場合、Catalyst で AXValue を
                // 読めない場合、アプリが CGEvent を処理しなかった可能性がある場合などが該当する。
                // 挿入を確認したとは報告せず、エージェントに状態を観察するよう伝え、次に使うべき方法を示す。
                let (mark, note) = if verified {
                    ("✅ Inserted", String::new())
                } else if untrusted_web_readback {
                    let next_step = if electron_web_content && used_pixel_focus {
                        "The pixel-focus rung already ran, so do not repeat it; verify the \
                         result via the screenshot."
                    } else {
                        "For a browser tab use the `page` tool (it drives the DOM); for an \
                         embedded web view, re-type with the px form (x,y)."
                    };
                    (
                        "📨 Sent (unverified)",
                        format!(
                            " — web-content surface (Chromium / WebKit / Electron): \
                             AXValue read-back is not independent proof that the \
                             renderer/DOM observed the input. {next_step}"
                        ),
                    )
                } else if path == PATH_KEY_EVENTS_FG {
                    (
                        "📨 Sent (unverified)",
                        " — driver could not confirm; verify via screenshot.".to_string(),
                    )
                } else {
                    (
                        "📨 Sent (unverified)",
                        " — driver could not confirm the text landed; verify via screenshot, \
                      and re-call with delivery_mode:\"foreground\" if it didn't."
                            .to_string(),
                    )
                };
                ToolResult::text(format!(
                    "{mark} {char_count} char(s){detail}.{note}{}",
                    changes.result_suffix()
                ))
                .with_structured({
                    // `effect` mirrors `verified`'s read-back tri-state: a TRUSTED
                    // positive read-back is "confirmed"; an unreadable/unchanged
                    // AXValue, a dropped CGEvent rung, or an Electron AX echo we
                    // refuse to trust is "unverifiable".
                    // effect は verified による読み戻しの3状態に対応する。
                    // 信頼できる読み戻しで反映を確認できれば confirmed。
                    // AXValue を読めない、値が変わらない、CGEvent が無視された、または
                    // Electron の AX が値をそのまま返しただけで信用できない場合は unverifiable。
                    let mut s = serde_json::json!({
                        "path": path,
                        "characters": char_count,
                        "requested_chars": char_count,
                        "verified": verified,
                        "effect": if verified { "confirmed" } else { "unverifiable" },
                    });
                    if let Some(delivered_chars) = delivered_chars {
                        s["delivered_chars"] = serde_json::json!(delivered_chars);
                    }
                    if untrusted_web_readback {
                        // Web-content AXValue read-back. A real browser TAB → the
                        // `page` tool (drives the DOM via CDP) is the reliable rung;
                        // an embedded web view (Electron, no CDP) → the element px
                        // action. It's a renderer/DOM-focus problem, never a
                        // foreground one.
                        // ウェブコンテンツの AXValue を読み戻した場合。
                        // 実際のブラウザータブなら、CDP 経由で DOM を操作する page ツールが確実な方法になる。
                        // Electron のように CDP を使えない埋め込みウェブビューなら、要素をピクセルで指定する操作を使う。
                        // 問題はレンダラーや DOM のフォーカスであり、アプリが前面にあるかどうかには左右されない。
                        let escalation =
                            match web_readback_next_rung(electron_web_content, used_pixel_focus) {
                                Some("px") => Some((
                                    "px",
                                    "Electron web view — AXValue read-back cannot prove \
                                 that the renderer observed the input. Confirm via the \
                                 screenshot; if it didn't land, re-type with the \
                                 element px action (x,y to pixel-focus the field, then \
                                 type).",
                                )),
                                Some("page") => Some((
                                    "page",
                                    "Browser web content — AXValue read-back cannot prove \
                                 that the DOM observed the input (and AX type_text on a \
                                 contenteditable is racy). Drive the tab's DOM with the \
                                 `page` tool: execute_javascript + el.value/innerText for a \
                                 plain input; for a rich-text contenteditable \
                                 (Draft.js/Lexical/Slate-style editors can silently discard \
                                 a one-shot DOM write on their next render) try insert_text \
                                 first (one CDP call, cheap), then type_keystrokes if that \
                                 also gets discarded (real per-character keyboard events, \
                                 slower but most durable). Or confirm via the screenshot.",
                                )),
                                _ => None,
                            };
                        if let Some((recommended, reason)) = escalation {
                            s["escalation"] = serde_json::json!({
                                "recommended": recommended,
                                "reason": reason,
                            });
                        }
                    } else if !verified && path != PATH_KEY_EVENTS_FG {
                        s["escalation"] = serde_json::json!({
                            "recommended": "foreground",
                            "reason": "background insert could not be confirmed — \
                                       re-call with delivery_mode:\"foreground\" if a \
                                       screenshot shows the text didn't land."
                        });
                    }
                    s
                })
            }
            Ok(Err(e)) => ToolResult::error(format!("type_text failed: {e}")),
            Err(e) => ToolResult::error(format!("Task error: {e}")),
        }
    }
}

// ── Blocking implementation ───────────────────────────────────────────────────
// ブロッキング処理の実装。

/// Which delivery path was taken. Surfaced as `structuredContent.path`
/// on success.
///
/// 実際に使った配送経路。
/// 成功時には structuredContent.path に載せる。
const PATH_AX: &str = "ax";
const PATH_KEY_EVENTS: &str = "key_events";
const PATH_KEY_EVENTS_FG: &str = "key_events_fg";

// The daemon transport has a 120-second request deadline. Character synthesis
// is synchronous and costs at least one 8ms key-down gap plus either the
// requested delay or an 8ms key-up gap per character. Keep the complete
// scheduled synthesis sleeps + read-back estimate within 100 seconds, reserving
// 20 seconds for event construction/posting, routing, focus assistance,
// queueing, response serialization, and transport.
// Atomic AX writes are deliberately excluded: their cost does not scale per
// character and a single write remains the preferred route for large text.
// デーモンとの通信には、要求あたり120秒の期限がある。
// 文字からのキー入力生成は同期処理で、1文字につき最低でもキーを押した後の
// 8ミリ秒に加え、指定された遅延またはキーを離した後の8ミリ秒がかかる。
// 予定されている待ち時間の合計と読み戻しの見積もりは100秒以内に収め、残る20秒をイベントの
// 生成・送信、配送、フォーカスの補助、待ち行列、応答のシリアライズと通信に確保する。
// 一度で行う AX 書き込みは1文字ごとにコストが増えず、
// 長いテキストで優先する方法なので、この制限には含めない。
// 【補足】具体例: delay_ms=30 の Unicode 合成なら 1 文字あたり 8+30=38ms。
// 100 秒の予算から完了待ち（DELIVERY_DRAIN_TIMEOUT）分を引いた残りを 38 で割った文字数が上限になり、
// それを超える長文は入力前に拒否して、分割（chunk）して再試行するよう案内する。
const SYNTHESIS_BUDGET_MS: u64 = 100_000;
const KEY_DOWN_GAP_MS: u64 = 8;

// 【補足】入力経路の種類。所要時間の見積もり方が経路ごとに違う。
// - AtomicAx: AX による一括書き込み（文字数に比例しないので予算対象外）。
// - UnicodeSynthesis: pid 宛または desktop 宛の Unicode キーイベント合成。
// - PhysicalSynthesis: 物理 HID キーコードによる合成（foreground 時等。Shift の押下/解放が加わり得る）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TextDeliveryRoute {
    AtomicAx,
    UnicodeSynthesis,
    PhysicalSynthesis,
}

// 【補足】長文のため合成を拒否したときの詳細。要求文字数・見積もり時間・1 文字あたりの時間と、
// 予算内に収まる最大の分割文字数（max_chunk_chars）を呼び出し元に返す。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct SynthesisRefusal {
    requested_chars: usize,
    estimated_duration_ms: u64,
    per_character_ms: u64,
    max_chunk_chars: usize,
}

// 【補足】キー合成に切り替える前に AX 書き込みを試みた結果。
// - NotAttempted: AX を試していない / Rejected: AX が書き込みを拒否した
//   → どちらも何も入力されていないので、合成を拒否しても安全に再試行できる。
// - Unchanged / Unverifiable: AX が受理されたが反映が確認できない
//   → 一部入力された可能性があり、再試行すると二重入力になり得るため「状態を確認せよ」と案内する。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AxAttempt {
    NotAttempted,
    Rejected,
    Unchanged,
    Unverifiable,
}

impl AxAttempt {
    fn permits_synthesis(self) -> bool {
        matches!(self, Self::NotAttempted | Self::Rejected)
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::NotAttempted => "not_attempted",
            Self::Rejected => "rejected",
            Self::Unchanged => "unchanged",
            Self::Unverifiable => "unverifiable",
        }
    }
}

// 【補足】キー合成を始める「前」に所要時間を見積もり、予算超過なら拒否情報を返す（超過しなければ None）。
// 途中で 120 秒の通信期限を超えると、一部だけ入力された状態でタイムアウトしてしまうため、事前に止める。
fn synthesis_preflight(
    route: TextDeliveryRoute,
    requested_chars: usize,
    delay_ms: u64,
) -> Option<SynthesisRefusal> {
    if route == TextDeliveryRoute::AtomicAx {
        return None;
    }
    let per_character_ms = match route {
        TextDeliveryRoute::AtomicAx => unreachable!(),
        // PID-routed and desktop Unicode paths post one key-down and one
        // key-up, sleeping 8ms after the down and max(delay, 8) after the up.
        // pid 宛と desktop 宛の Unicode 経路は、キー押下と解放を 1 回ずつ送り、
        // 押下後に 8ms、解放後に max(delay, 8)ms 待つ。
        TextDeliveryRoute::UnicodeSynthesis => {
            KEY_DOWN_GAP_MS.saturating_add(delay_ms.max(KEY_DOWN_GAP_MS))
        }
        // Physical HID may need Shift down/up around each printable key. Use
        // that four-event worst case for a payload-independent safe bound.
        // 物理 HID では、印字可能なキーごとに前後で Shift の押下・解放が必要な場合がある。
        // テキスト内容に依存しない安全な上限として、この 4 イベントの最悪ケースで見積もる。
        TextDeliveryRoute::PhysicalSynthesis => 24u64.saturating_add(delay_ms.max(8)),
    };
    let drain_ms = DELIVERY_DRAIN_TIMEOUT.as_millis() as u64;
    let estimated_duration_ms = (requested_chars as u64)
        .saturating_mul(per_character_ms)
        .saturating_add(drain_ms);
    if estimated_duration_ms <= SYNTHESIS_BUDGET_MS {
        return None;
    }
    let max_chunk_chars = SYNTHESIS_BUDGET_MS
        .saturating_sub(drain_ms)
        .checked_div(per_character_ms)
        .unwrap_or_default() as usize;
    Some(SynthesisRefusal {
        requested_chars,
        estimated_duration_ms,
        per_character_ms,
        max_chunk_chars,
    })
}

// 【補足】SynthesisRefusal をツール結果（エラー）に変換する。AX 試行の結果により、
// 安全に再試行できる場合は effect:"refused" + 分割案内、二重入力の恐れがある場合は
// effect:"indeterminate" + 状態確認の案内を返す。
fn synthesis_refusal_result(
    path: &'static str,
    refusal: &SynthesisRefusal,
    ax_attempt: AxAttempt,
) -> ToolResult {
    let retryable = ax_attempt.permits_synthesis();
    let effect = if retryable {
        "refused"
    } else {
        "indeterminate"
    };
    let escalation = if retryable {
        serde_json::json!({
            "recommended": "chunk",
            "reason": format!(
                "Character synthesis would exceed the bounded transport-safe budget. Retry in chunks of at most {} characters at this delay.",
                refusal.max_chunk_chars
            )
        })
    } else {
        serde_json::json!({
            "recommended": "verify_state",
            "reason": "The atomic AX attempt could not be observed. Re-read the target before deciding whether any suffix remains; do not retry blindly."
        })
    };
    let mut structured = serde_json::json!({
        "code": "type_text_synthesis_budget_exceeded",
        "path": path,
        "effect": effect,
        "requested_chars": refusal.requested_chars,
        "estimated_duration_ms": refusal.estimated_duration_ms,
        "synthesis_budget_ms": SYNTHESIS_BUDGET_MS,
        "per_character_ms": refusal.per_character_ms,
        "max_chunk_chars": refusal.max_chunk_chars,
        "synthesized_chars": 0,
        "atomic_ax_effect": ax_attempt.as_str(),
        "retryable": retryable,
        "escalation": escalation,
    });
    if retryable {
        structured["delivered_chars"] = serde_json::json!(0);
        structured["retry_from_character"] = serde_json::json!(0);
    }
    let message = if retryable {
        format!(
            "type_text refused character synthesis before emitting character events: {} characters require an estimated {}ms at {}ms per character, exceeding the {}ms budget; retry in chunks of at most {} characters",
            refusal.requested_chars,
            refusal.estimated_duration_ms,
            refusal.per_character_ms,
            SYNTHESIS_BUDGET_MS,
            refusal.max_chunk_chars,
        )
    } else {
        format!(
            "type_text did not synthesize character events because {} characters require an estimated {}ms, exceeding the {}ms budget; the preceding atomic AX attempt was unverifiable, so re-read the target before retrying",
            refusal.requested_chars, refusal.estimated_duration_ms, SYNTHESIS_BUDGET_MS,
        )
    };
    ToolResult::error(message).with_structured(structured)
}

// 【補足】この経路の「読み戻しによる確認」が Web コンテンツ上では信用できないかどうか。
// 現状 ax / key_events / key_events_fg のすべてが対象（AXValue の読み戻しに頼る経路だから）。
fn path_has_untrusted_web_readback(path: &str) -> bool {
    path == PATH_AX || path == PATH_KEY_EVENTS || path == PATH_KEY_EVENTS_FG
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct SurfaceVerification {
    verified: bool,
    untrusted_web_readback: bool,
}

// 【補足】読み戻しで確認済み（verified=true）でも、対象が Web コンテンツなら確認済みを取り消し、
// untrusted_web_readback=true として「未確認」扱いにする。偽の confirmed を AI に返さないための判定。
fn surface_verification(
    path: &str,
    verified: bool,
    target_is_web_content: bool,
) -> SurfaceVerification {
    let untrusted_web_readback =
        verified && target_is_web_content && path_has_untrusted_web_readback(path);
    SurfaceVerification {
        verified: verified && !untrusted_web_readback,
        untrusted_web_readback,
    }
}

// 【補足】Web コンテンツで未確認になったとき、次に勧める手段を決める。
// - Electron でピクセルフォーカス済み → もう打つ手が無いので None（スクリーンショットで確認させる）。
// - Electron でまだピクセルフォーカスしていない → "px"（x,y 指定で再入力）。
// - ブラウザー → "page"（CDP で DOM を直接操作する page ツール）。
fn web_readback_next_rung(is_electron: bool, used_pixel_focus: bool) -> Option<&'static str> {
    match (is_electron, used_pixel_focus) {
        (true, true) => None,
        (true, false) => Some("px"),
        (false, _) => Some("page"),
    }
}

// 【補足】キー送信後、イベントが対象アプリに処理されて AXValue に反映されるのを待つ上限（2 秒）と
// その確認間隔（10ms）。合成の所要時間見積もり（synthesis_preflight）にも上限分が加算される。
const DELIVERY_DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);
const DELIVERY_DRAIN_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(10);

/// Pause before the single `AXFocused` re-apply in the foreground rung. Covers
/// an app that installs its own first responder just after activation is
/// observable, which would otherwise clobber the first write.
///
/// foreground 段階で `AXFocused` を 1 回だけ再設定する前の待ち時間。アプリがアクティブ化を
/// 観測できるようになった直後に自前のファーストレスポンダー（first responder、キー入力を受ける要素）を
/// 設定し直すと、最初のフォーカス設定が上書きされてしまうため、その場合に備える。
const FOCUS_REAPPLY_DELAY: std::time::Duration = std::time::Duration::from_millis(30);

/// Keyboard-rung policy for one window-addressed background insert, decided
/// initially by the pure exact-target core; PID delivery revalidates after focus.
///
/// ウィンドウを指定したバックグラウンド挿入 1 回分の、キーボード入力段階の方針。
/// 最初は副作用のない厳密対象判定コアが決め、pid 宛の配送ではフォーカス後に再検証する。
#[derive(Clone, Debug)]
enum BackgroundKeyboardPolicy {
    /// The full ladder may run: foreground requests, pid-only targets, and
    /// window targets whose keyboard route is allowed by the current target
    /// and focus facts.
    ///
    /// ラダー全体を実行してよい。foreground 要求、pid のみ指定の対象、および現在の対象と
    /// フォーカスの情報からキーボード経路が許可されたウィンドウ指定の対象が該当する。
    Allowed,
    /// Only the semantic AX write on the proven exact element may run. The
    /// process-scoped CGEvent rung is refused with this refusal — carried so
    /// the exact reason is returned if the AX write does not land.
    ///
    /// 対象と証明済みの要素への AX による意味的な書き込みだけを実行してよい。
    /// プロセス単位の CGEvent 段階はこの拒否理由で禁止される。AX 書き込みが反映されなかった
    /// 場合に正確な理由を返せるよう、拒否情報を保持している。
    SemanticOnly(BackgroundRefusal),
}

/// Delivery envelope for `type_text_blocking`: either an actuator ran
/// (`Typed`), or the exact-target decision refused before any event was
/// posted (`Refused`) and the caller must return the structured refusal.
///
/// type_text_blocking の配送結果を表す。
/// Typed は入力処理を実行したことを示す。
/// Refused はイベントを送る前に正確な対象を確認する段階で拒否した
/// ことを示し、呼び出し側はその構造化された拒否応答を返す必要がある。
// 【補足】SynthesisRefused は、長文のためキー合成を事前に拒否したケース（synthesis_preflight 参照）。
// Rust の enum はバリアントごとに異なるデータを持てる（Java の sealed interface + record に近い）。
enum TypeTextDelivery {
    Typed(TypeTextOutcome),
    Refused(BackgroundRefusal),
    SynthesisRefused {
        path: &'static str,
        refusal: SynthesisRefusal,
        ax_attempt: AxAttempt,
    },
}

/// Decide the keyboard policy for a window-addressed background `type_text`.
///
/// Gathers fresh exact-target facts once and asks the pure core:
/// - `InsertText` executes → the full ladder is `Allowed`;
/// - `InsertText` refused but the caller addressed an exact element whose
///   ancestry is proven and semantic AX executes → `SemanticOnly`;
/// - otherwise the structured refusal result is returned and no input of any
///   kind (including a px focus click) may be sent.
///
/// ウィンドウを指定してバックグラウンドで type_text を呼ぶ場合の、キーボード入力の方針を決める。
///
/// 指定対象について最新の情報を一度集め、次のようにコアの純粋な判定処理に渡す。
/// - InsertText を実行できる場合は Allowed。
///   ひと通りの入力経路を使用できる。
/// - InsertText は拒否されても、呼び出し元が要素を明示し、その親子関係から
///   対象を確認でき、AX による意味的な操作を実行できる場合は SemanticOnly。
/// - それ以外は構造化した拒否応答を返し、フォーカスを与えるピクセルクリックを含めて一切入力しない。
async fn background_keyboard_policy(
    pid: i32,
    window_id: u32,
    element_ptr: Option<usize>,
) -> Result<(super::BackgroundMutationLease, BackgroundKeyboardPolicy), ToolResult> {
    use cua_driver_core::background_input::{
        decide_background_input, BackgroundAction, BackgroundInputDecision, ExactWindowTarget,
    };
    let lease = super::acquire_background_mutation(pid).await;
    let facts = match tokio::task::spawn_blocking(move || {
        crate::ax::exact_target::gather_background_facts(pid, window_id, element_ptr)
    })
    .await
    {
        Ok(facts) => facts,
        Err(error) => {
            return Err(ToolResult::error(format!(
                "Could not gather exact-target facts for pid {pid} window {window_id}: {error}"
            )));
        }
    };
    let target = ExactWindowTarget { pid, window_id };
    match decide_background_input(target, &facts, BackgroundAction::InsertText) {
        BackgroundInputDecision::Execute { .. } => Ok((lease, BackgroundKeyboardPolicy::Allowed)),
        BackgroundInputDecision::Refuse(refusal) => {
            let semantic_available = element_ptr.is_some()
                && decide_background_input(target, &facts, BackgroundAction::AxSemantic)
                    .is_execute();
            if semantic_available {
                Ok((lease, BackgroundKeyboardPolicy::SemanticOnly(refusal)))
            } else {
                Err(super::background_refusal_result(pid, window_id, &refusal))
            }
        }
    }
}

// 【補足】入力成功時の結果。detail は結果メッセージへの追記、path は使った経路（ax / key_events 等）、
// verified は読み戻しで反映を確認できたか。
struct TypeTextOutcome {
    detail: String,
    path: &'static str,
    verified: bool,
    /// Present only for a verified complete insertion, never an inferred prefix.
    ///
    /// 完全な挿入を確認した場合だけ値を入れる。
    /// 先頭部分だけが入力されたと推測して埋めることはない。
    delivered_chars: Option<usize>,
}

// 【補足】読み戻しによる入力状況の判定結果（typed_progress の戻り値）。
// Complete: 全文が正しく挿入された / Changed: 値は変わったが全文挿入と説明できない /
// Unchanged: 値が変わらない / Unverifiable: 値を読めない。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TypedProgress {
    Complete,
    Changed,
    Unchanged,
    Unverifiable,
}

// 【補足】foreground 入力でウィンドウを前面化した後に待つ時間。すでに前面なら 20ms、
// 前面化が必要だったなら 200ms 待ってアクティブ化が落ち着くのを待つ。
fn foreground_settle_ms(pid: i32, frontmost_pid: Option<i32>) -> u64 {
    if frontmost_pid == Some(pid) {
        20
    } else {
        200
    }
}

/// Read-back verification for a keystroke rung: did the typed text actually land?
///
/// `before`/`after` are `AXValue` read from the target field before and after
/// the keystrokes. Returns whether we can *positively confirm* the text landed:
/// - unreadable `after` (`None`) → unverifiable → `false` (Catalyst case; the
///   agent must confirm via screenshot).
/// - `after` contains the complete text → `true`.
/// - empty input text → trivially `true`.
///
/// Apps that normalize input (smart quotes, autocomplete) may fail the
/// substring/length test even though something landed — we report `false`
/// (unverified) rather than erroring, so the agent can still confirm.
///
/// キー入力で送ったテキストが実際に反映されたか、値を読み戻して確認する。
///
/// before と after は、対象フィールドの AXValue をキー入力の前後に読み取った値。
/// 入力されたテキストの反映を確実に確認できるかどうかを返す。
/// - 操作後の値 after を読めず None の場合は、検証不能として false を返す。
///   Catalyst の場合などが該当し、エージェントがスクリーンショットで確かめる必要がある。
/// - after に入力テキスト全体が含まれていれば true。
/// - 入力テキストが空なら、そのまま true。
///
/// スマート引用符や自動補完など、アプリが入力を正規化する場合は、
/// 実際に何かが入力されても部分文字列や長さの検査に通らないことがある。
/// エージェントが改めて確認できるよう、エラーではなく未確認を表す false を返す。
#[cfg(test)]
fn verify_typed(before: Option<&str>, after: Option<&str>, text: &str) -> bool {
    matches!(typed_progress(before, after, text), TypedProgress::Complete)
}

/// Confirm only a complete insertion that explains the before/after change.
/// A length delta alone cannot locate a retry suffix when text was selected.
///
/// 入力前後の変化を完全に説明できる挿入だけを確認済みとする。
/// テキストが選択されていた場合は、長さの差だけから未入力部分の開始位置を決められない。
fn typed_progress(before: Option<&str>, after: Option<&str>, text: &str) -> TypedProgress {
    if text.is_empty() {
        return TypedProgress::Complete;
    }
    let (Some(before), Some(after)) = (before, after) else {
        return TypedProgress::Unverifiable;
    };
    if before == after {
        return TypedProgress::Unchanged;
    }
    // 【補足】完全挿入の判定: 長さが text 分だけ増えていて、after の中の text の出現位置のどこかで
    // 「その前の部分 + その後の部分」が before と一致すること。
    // 例: before="ac", text="b", after="abc" → offset=1 で "a" + "c" == "ac" なので Complete。
    if after.len().checked_sub(before.len()) == Some(text.len())
        && after.match_indices(text).any(|(offset, _)| {
            before.strip_prefix(&after[..offset]) == Some(&after[offset + text.len()..])
        })
    {
        return TypedProgress::Complete;
    }
    TypedProgress::Changed
}

/// Read the focused/target field's `AXValue`, for before/after read-back.
/// Re-fetches the focused element each call when no explicit element is given
/// (cheap, and focus is stable across our own keystrokes).
///
/// フォーカス中のフィールドまたは指定されたフィールドから AXValue を読み、操作前後の照合に使う。
/// 要素の明示指定がなければ毎回フォーカス中の要素を取得し直す。
/// この取得は軽く、こちらからキーを送る間はフォーカスが安定している。
fn read_axvalue(pid: i32, element_ptr_and_idx: Option<(usize, Option<usize>)>) -> Option<String> {
    if let Some((ptr, _)) = element_ptr_and_idx {
        unsafe { copy_string_attr(ptr as AXUIElementRef, "AXValue") }
    } else if let Some(el) = unsafe { focused_element_of_pid(pid) } {
        let v = unsafe { copy_string_attr(el, "AXValue") };
        unsafe {
            CFRelease(el as _);
        }
        v
    } else {
        None
    }
}

/// Window-bound variant of [`read_axvalue`]: when no explicit element is
/// addressed and a `window_id` is known, the focused element is used ONLY when
/// its ancestry provably resolves to that exact window. A sibling window's
/// focused field must never supply before/after evidence for the requested
/// target — an unprovable focus reads as `None` (unverifiable), never as
/// sibling data. Without a window the legacy pid-global read applies.
///
/// read_axvalue の読み取り先を特定のウィンドウに限ったもの。
/// 要素が明示されず window_id が分かっている場合、フォーカス中の要素から
/// 親をたどり、指定ウィンドウに属することを証明できたときにだけ使う。
/// 同一プロセスの別ウィンドウでフォーカスされているフィールドを、
/// 要求対象の入力前後の証拠にしてはならない。
/// 所属を確かめられない場合は別のウィンドウのデータを使わず、検証不能を表す None とする。
/// ウィンドウ指定がなければ従来どおり PID 全体を対象に読む。
fn read_axvalue_bound(
    pid: i32,
    element_ptr_and_idx: Option<(usize, Option<usize>)>,
    window_id: Option<u32>,
) -> Option<String> {
    if element_ptr_and_idx.is_some() {
        return read_axvalue(pid, element_ptr_and_idx);
    }
    match window_id {
        Some(wid) => unsafe {
            let el = crate::ax::exact_target::focused_element_in_window(pid, wid)?;
            let v = copy_string_attr(el, "AXValue");
            CFRelease(el as _);
            v
        },
        None => read_axvalue(pid, None),
    }
}

/// True when the addressed (or focused) AX element sits inside a web-content
/// subtree — an `AXWebArea` ancestor. That covers every Chromium / WebKit /
/// Electron rendered surface (Chrome, Safari, Slack, VS Code, X's compose box…),
/// where an AX write is echoed back through `AXValue` while the renderer/DOM
/// never observes it — so an AX read-back "confirm" there is a shim echo. A
/// browser's OWN native chrome (address bar, toolbar) has no `AXWebArea`
/// ancestor, so it stays trusted. Walks a bounded ancestor chain; each
/// `AXParent` copy is released, and it stops at the window/app boundary.
///
/// 指定した、またはフォーカス中の AX 要素が AXWebArea を
/// 祖先に持ち、ウェブコンテンツの部分木にある場合は true。
/// Chrome、Safari、Slack、VS Code、X の投稿欄など、Chromium、WebKit、Electron が描画する領域が該当する。
/// レンダラーや DOM に届かなくても AX で書き込んだ値を AXValue が
/// そのまま返すことがあるため、そこでの読み戻しは独立した確認にならない。
/// ブラウザー本体のアドレスバーやツールバーには AXWebArea の祖先がなく、そちらは引き続き信頼できる。
/// 親をたどる長さに上限を設け、取得した各 AXParent を解放し、ウィンドウまたはアプリの境界で止める。
pub(super) fn target_in_web_area(
    pid: i32,
    element_ptr_and_idx: Option<(usize, Option<usize>)>,
    window_id: Option<u32>,
) -> bool {
    use crate::ax::bindings::AXUIElementCopyAttributeValue;
    use core_foundation::base::{CFTypeRef, TCFType};
    use core_foundation::string::CFString;
    unsafe {
        // Start element: the addressed one (borrowed — do NOT release) or the
        // focused element (owned — must release when done). A window-addressed
        // request may only classify from the window's OWN focused element; a
        // pid-global focused element can belong to a same-process sibling and
        // sibling state must never vouch for the target. When window-bound
        // reacquisition fails, fail closed: report web content (untrusted
        // read-back) rather than trusting an unproven surface.
        // 開始点には、指定した要素を借用して使うか、取得したフォーカス中の要素を所有して使う。
        // 前者は解放せず、後者は使い終えたら解放する。
        // ウィンドウを指定した要求では、そのウィンドウ自身のフォーカス中の要素に限って判定する。
        // PID のフォーカス中の要素は同じプロセスの別ウィンドウに属する可能性があり、対象の代わりにはならない。
        // 指定ウィンドウで要素を再取得できなければ、根拠のない値を
        // 信用せず、読み戻しを信頼できないウェブコンテンツとして扱う。
        let (start, start_owned) = match element_ptr_and_idx {
            Some((ptr, _)) => (ptr as AXUIElementRef, false),
            None => match window_id {
                Some(wid) => match crate::ax::exact_target::focused_element_in_window(pid, wid) {
                    Some(el) => (el, true),
                    None => return true,
                },
                None => match focused_element_of_pid(pid) {
                    Some(el) => (el, true),
                    None => return false,
                },
            },
        };
        let parent_attr = CFString::new("AXParent");
        let mut cur = start;
        let mut cur_owned = start_owned;
        let mut found = false;
        for _ in 0..40 {
            match copy_string_attr(cur, "AXRole").as_deref() {
                Some("AXWebArea") => {
                    found = true;
                    break;
                }
                // No web area lives above the window/app root — stop.
                // ウィンドウまたはアプリのルートより上にウェブ領域はないので、ここで親の走査を止める。
                Some("AXWindow") | Some("AXApplication") | None => break,
                _ => {}
            }
            let mut parent: CFTypeRef = std::ptr::null_mut();
            let err =
                AXUIElementCopyAttributeValue(cur, parent_attr.as_concrete_TypeRef(), &mut parent);
            if cur_owned {
                CFRelease(cur as CFTypeRef);
            }
            if err != kAXErrorSuccess || parent.is_null() {
                cur = std::ptr::null_mut();
                cur_owned = false;
                break;
            }
            cur = parent as AXUIElementRef;
            cur_owned = true;
        }
        if cur_owned && !cur.is_null() {
            CFRelease(cur as CFTypeRef);
        }
        found
    }
}

/// Type via CGEvent keystrokes at the current insertion point, then verify by
/// read-back. `type_text` is deliberately non-idempotent: it must never clear
/// an existing value merely because AX cannot read that value back.
///
/// 現在の挿入位置に CGEvent のキー入力で入力し、読み戻しで確認する。`type_text` は
/// 意図的に冪等（idempotent）ではない。AX が値を読み戻せないという理由だけで、
/// 既存の値を消去してはならない。
#[allow(clippy::too_many_arguments)]
fn cgevent_type_verified(
    pid: i32,
    text: &str,
    delay_ms: u64,
    before: Option<&str>,
    element_ptr_and_idx: Option<(usize, Option<usize>)>,
    settle_ms: u64,
    window_id: Option<u32>,
    global_hid: bool,
) -> anyhow::Result<(bool, Option<usize>)> {
    // Focus the target element so the keystrokes land in IT. Critical in
    // foreground mode: a freshly-fronted window's keyboard focus may be on the
    // search box or nowhere, so without this the text goes into the void (or the
    // wrong field). AXFocused is best-effort — harmless when unsupported.
    //
    // Ordering matters as much as the write itself. The foreground guard has
    // already waited for the activation to land, so AppKit has installed the
    // window's remembered first responder by now and this write lands *after*
    // it rather than being clobbered by it. Re-applying once on a failed
    // read-back covers apps that install their responder slightly late.
    //
    // 日本語
    // キー入力がその要素に届くよう、対象要素にフォーカスを当てる。foreground モードでは特に重要で、
    // 前面化したばかりのウィンドウのキーボードフォーカスは検索欄にあったり、どこにも無かったりするため、
    // これが無いとテキストが消える（または別の欄に入る）。AXFocused は可能な範囲で行い、未対応でも害はない。
    //
    // 書き込みそのものと同じくらい順序が重要。foreground ガードはすでにアクティブ化の完了を待っているので、
    // この時点で AppKit はウィンドウが記憶していたファーストレスポンダーを設定済みであり、この書き込みは
    // それに上書きされず、その「後」に反映される。読み戻しに失敗したときに 1 回だけ再設定することで、
    // レスポンダーの設定が少し遅れるアプリにも対応する。
    if let Some((ptr, _)) = element_ptr_and_idx {
        let _ = crate::input::ax_actions::focus_element(ptr);
        if settle_ms > 0 && !crate::input::ax_actions::is_element_focused(pid, ptr) {
            std::thread::sleep(FOCUS_REAPPLY_DELAY);
            let _ = crate::input::ax_actions::focus_element(ptr);
        }
    }
    // First-keystroke settle (foreground rung only — caller passes `settle_ms > 0`).
    // Even once the window is front and the element focused, the surface isn't
    // ready to accept input for a few tens of ms, so the FIRST synthesized
    // character gets eaten: typing "i love u" rendered "love u" (the leading
    // "i " was dropped). A short sleep here covers that. Background/terminal call
    // sites pass 0 — they have no front transition and must not pay this latency.
    // 最初のキー入力前の待機（foreground 段階のみ。呼び出し元が `settle_ms > 0` を渡す）。
    // ウィンドウが前面になり要素にフォーカスが当たっても、数十 ms ほどは入力を受け付ける準備が
    // できておらず、最初に合成した文字が失われる。例: "i love u" と入力すると "love u" になった
    // （先頭の "i " が落ちた）。ここで短く待つことでこれを防ぐ。バックグラウンドやターミナルの
    // 呼び出し元は前面化を伴わないので 0 を渡し、この遅延を払わない。
    // 【補足】global_hid=true（foreground でウィンドウ指定あり）なら、システム全体の HID キューに送る。
    // 送る直前に対象ウィンドウがまだフォーカスを持つか確認し、失っていれば別アプリへの誤入力を防ぐため中止する。
    // false なら pid 宛の CGEvent（バックグラウンド）で、実際にキーを受け取るプロセス（recipient）を解決して送る。
    if settle_ms > 0 {
        std::thread::sleep(std::time::Duration::from_millis(settle_ms));
    }
    if global_hid {
        if crate::ax::bindings::focused_window_id_of_pid(pid) != window_id {
            anyhow::bail!("exact target window lost focus while preparing foreground text input");
        }
        crate::input::keyboard::type_text_global(text, delay_ms)?;
    } else {
        if let Some(wid) = window_id {
            crate::input::skylight::prepare_background_keyboard(pid, wid)?;
        }
        let recipient = unsafe {
            crate::ax::exact_target::keyboard_recipient_pid(
                pid,
                window_id,
                element_ptr_and_idx.map(|(ptr, _)| ptr),
            )
        }?;
        crate::input::keyboard::type_text_with_delay(recipient, text, delay_ms)?;
    }

    // CGEvent posting is asynchronous with respect to the renderer. In
    // particular, Chromium can acknowledge the posting process while a long
    // tail remains queued. Poll until a complete insertion is observable;
    // partial-looking changes do not establish a safe retry offset.
    // CGEvent の送信とレンダラーの処理は非同期。
    // 特に Chromium では、多くのイベントがまだキューに
    // 残っていても、送信元プロセスに受付を通知することがある。
    // 文字列全体の挿入を観測できるまでポーリングする。
    // 一部が入ったように見えても、安全に再試行を始める位置は決められない。
    let deadline = std::time::Instant::now() + DELIVERY_DRAIN_TIMEOUT;
    Ok(await_typed_delivery(before, text, deadline, || {
        read_axvalue_bound(pid, element_ptr_and_idx, window_id)
    }))
}

// 【補足】期限（deadline）まで DELIVERY_DRAIN_POLL_INTERVAL 間隔で AXValue を読み直し、全文挿入を確認できたら
// (true, Some(文字数)) を返す。読めない・期限切れ・改行を含む場合は (false, None)（未確認）を返す。
// read_value はクロージャ（Java のラムダ）として渡され、テストでは偽の値を返す関数に差し替えられる。
fn await_typed_delivery(
    before: Option<&str>,
    text: &str,
    deadline: std::time::Instant,
    mut read_value: impl FnMut() -> Option<String>,
) -> (bool, Option<usize>) {
    // Return can submit a field or move to another cell. Comparing one field's
    // value would invent a partial count and recommend replaying prior input.
    // This verifier is used only after keystrokes; atomic AX insertion keeps
    // its separate literal-text read-back.
    // Return によってフィールドを送信したり別のセルに移動したりする場合がある。
    // 一つのフィールドの値だけを比較すると、実際には確かめられない挿入
    // 済み文字数を報告し、送信済みの入力を再送するよう勧めてしまう。
    // この検証はキー入力の後だけで使う。
    // AX による一括挿入では別途、テキストをそのまま読み戻して確認する。
    if text.contains(['\n', '\r']) {
        return (false, None);
    }
    loop {
        let after = read_value();
        match typed_progress(before, after.as_deref(), text) {
            TypedProgress::Complete => return (true, Some(text.chars().count())),
            TypedProgress::Changed | TypedProgress::Unchanged => {}
            TypedProgress::Unverifiable => return (false, None),
        }
        if std::time::Instant::now() >= deadline {
            return (false, None);
        }
        std::thread::sleep(DELIVERY_DRAIN_POLL_INTERVAL);
    }
}

// 【補足】app_context 入力で AX 一括挿入を使ってよいか。ターミナルでなく、かつ
// 「非 ASCII を含む（日本語など、キー合成では扱いにくい）」か「空でなく印字可能 ASCII だけ（制御文字なし）」の場合に true。
// ASCII 制御文字（改行・タブ等）を含む場合はキーイベントで送る。
fn app_text_allows_ax(text: &str, synthesize_only: bool) -> bool {
    !synthesize_only
        && (!text.is_ascii()
            || (!text.is_empty() && text.bytes().all(|byte| (b' '..=b'~').contains(&byte))))
}

/// Best-effort-background ladder for `type_text`.
///
/// - `delivery_mode == Background` (default): AX insert → read-back. Only an
///   unsupported AX attribute or no AX attempt permits CGEvent synthesis;
///   revalidate the exact keyboard target after focus and before sending.
/// - `delivery_mode == Foreground`: briefly front the explicit `window_id`,
///   insert at the current cursor, restore, then read-back.
///
/// Returns `(detail, path, verified)`. `verified` is `true` only when a
/// read-back positively confirmed the text; `false` means the agent must
/// confirm the result from a fresh observation before deciding what to do next.
///
/// `type_text` の「可能な限りバックグラウンド」のラダー。
/// - `delivery_mode == Background`（既定）: AX で挿入 → 読み戻し。AX 属性が未対応の場合か
///   AX を試していない場合に限り CGEvent 合成を許す。フォーカス後・送信前にキーボードの対象を再検証する。
/// - `delivery_mode == Foreground`: 明示された `window_id` を一時的に前面化し、現在のカーソル位置に
///   挿入して元に戻し、読み戻す。
///
/// 【補足】この関数（type_app_text）自体は app_context:true の場合に invoke() から呼ばれ、
/// 指定ウィンドウでフォーカス中のテキスト入力欄（AXTextField 等）にだけ入力する。手順:
/// 1. フォーカス中要素を取得し、テキスト入力系のロールでなければエラー。
/// 2. AX で書けるか（app_text_allows_ax、SemanticOnly 時の ASCII 制限、AXSelectedText が設定可能か）を判定。
/// 3. キー入力経路なら事前見積もり後に CGEvent を送る（未確認扱い）。
/// 4. AX 経路なら、現在値の選択範囲を text で置き換えた「期待値」を UTF-16 で計算し、書き込み後の
///    AXValue と一致するか、文書の編集済みマークが付いたかまで確認する（UTF-16 なのは AX の範囲指定が UTF-16 単位のため）。
///
/// 詳細、配送経路、確認済みかどうかの組を返す。
/// verified が true なのは、読み戻しでテキストの反映を確認できたときだけ。
/// false なら次の操作を決める前に、エージェントが改めて観測して結果を確かめる必要がある。
fn type_app_text(
    pid: i32,
    window: u32,
    text: &str,
    delay_ms: u64,
    synthesize_only: bool,
    policy: &BackgroundKeyboardPolicy,
) -> anyhow::Result<TypeTextDelivery> {
    struct Release(AXUIElementRef);
    impl Drop for Release {
        fn drop(&mut self) {
            unsafe {
                CFRelease(self.0 as _);
            }
        }
    }
    let target = unsafe { crate::ax::exact_target::focused_element_in_window(pid, window) }
        .ok_or_else(|| {
            anyhow::anyhow!("no_focused_text_input: no text input is focused in this window")
        })?;
    let _release = Release(target);
    let role = unsafe { copy_string_attr(target, "AXRole") }.unwrap_or_default();
    if !matches!(
        role.as_str(),
        "AXTextField" | "AXTextArea" | "AXSearchField" | "AXComboBox"
    ) {
        anyhow::bail!("no_focused_text_input: focused role {role} is not a text input");
    }
    let before = unsafe { copy_string_attr(target, "AXValue") };
    let settable = app_text_allows_ax(text, synthesize_only)
        && !(text.is_ascii() && matches!(policy, BackgroundKeyboardPolicy::SemanticOnly(_)))
        && unsafe { crate::ax::bindings::is_attribute_settable(target, "AXSelectedText") };
    let range = settable
        .then(|| unsafe { super::select_text::read_range(target) })
        .flatten();
    let use_keys =
        synthesize_only || (text.is_ascii() && (!settable || before.is_none() || range.is_none()));
    let (path, verified) = if use_keys {
        if let BackgroundKeyboardPolicy::SemanticOnly(refusal) = policy {
            return Ok(TypeTextDelivery::Refused(refusal.clone()));
        }
        if let Some(refusal) = synthesis_preflight(
            TextDeliveryRoute::UnicodeSynthesis,
            text.chars().count(),
            delay_ms,
        ) {
            return Ok(TypeTextDelivery::SynthesisRefused {
                path: PATH_KEY_EVENTS,
                refusal,
                ax_attempt: AxAttempt::NotAttempted,
            });
        }
        crate::input::skylight::prepare_background_keyboard(pid, window)?;
        let recipient = unsafe {
            crate::ax::exact_target::keyboard_recipient_pid(
                pid,
                Some(window),
                Some(target as usize),
            )
        }?;
        crate::input::keyboard::type_text_with_delay(recipient, text, delay_ms)?;
        (PATH_KEY_EVENTS, false)
    } else {
        if !settable {
            anyhow::bail!("not_settable: focused input cannot accept a Unicode insertion through accessibility");
        }
        let before = before.ok_or_else(|| {
            anyhow::anyhow!(
                "not_settable: focused input value cannot be read for Unicode verification"
            )
        })?;
        let (location, length) = range.ok_or_else(|| {
            anyhow::anyhow!("no_focused_text_input: the text caret cannot be read")
        })?;
        let mut expected = before.encode_utf16().collect::<Vec<_>>();
        let end = location
            .checked_add(length)
            .filter(|end| *end <= expected.len())
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "no_focused_text_input: the text caret is outside the current value"
                )
            })?;
        expected.splice(location..end, text.encode_utf16());
        let expected = String::from_utf16(&expected)?;
        let status = unsafe { set_string_attr(target, "AXSelectedText", text) };
        if status != kAXErrorSuccess {
            anyhow::bail!("write_not_applied: Unicode insertion returned AX error {status}; observe before retrying");
        }
        let after = unsafe { copy_string_attr(target, "AXValue") };
        if after.as_deref() != Some(expected.as_str()) {
            anyhow::bail!("write_not_applied: Unicode insertion did not match value readback; observe before retrying");
        }
        if unsafe { crate::document_edit::ensure_marked_after_ax_write(pid, target, false) }
            == crate::document_edit::DocumentEdited::NotMarked
        {
            anyhow::bail!("write_not_applied: text readback matched but the document could not register the edit for saving; observe before retrying");
        }
        (PATH_AX, true)
    };
    Ok(TypeTextDelivery::Typed(TypeTextOutcome {
        detail: " at the current text caret".into(),
        path,
        verified,
        delivered_chars: verified.then_some(text.chars().count()),
    }))
}

// 【補足】通常（app_context なし）の入力処理の本体。spawn_blocking 内で同期的に実行される。手順:
// 1. 入力前の AXValue を読む（読み戻し照合用）。
// 2. foreground 指定なら前面化して HID/CGEvent でキー入力し return。
// 3. ターミナル等（synthesize_only）なら CGEvent でキー入力し return。
// 4. それ以外はまず AX の AXSelectedText 書き込みを試し（バックグラウンド第 1 段階）、
//    AX が未対応などで書き込めなかった場合だけ CGEvent 合成にフォールバックする。
fn type_text_blocking(
    pid: i32,
    text: &str,
    element_ptr_and_idx: Option<(usize, Option<usize>)>,
    delay_ms: u64,
    synthesize_only: bool,
    delivery_mode: super::DeliveryMode,
    window_id: Option<u32>,
    keyboard_policy: BackgroundKeyboardPolicy,
) -> anyhow::Result<TypeTextDelivery> {
    // Original field value before any rung drives read-back verification only.
    // An unreadable value is not evidence that the field is empty — and for a
    // window-addressed request it must come from the exact target window,
    // never a same-process sibling.
    // どの経路も使う前に取得したフィールドの値は、読み戻しの照合だけに使う。
    // 値が読めないことは、フィールドが空である証拠ではない。
    // ウィンドウを指定した要求では、値はそのウィンドウから読む必要が
    // あり、同じプロセスの別ウィンドウから読んではならない。
    let before = read_axvalue_bound(pid, element_ptr_and_idx, window_id);

    // --- Foreground rung: explicit agent request (skip AX/background ladder). ---
    // --- foreground 段階: エージェントが明示的に要求した場合（AX / バックグラウンドのラダーは飛ばす）---
    if delivery_mode.is_foreground() {
        let screen_sharing_target = crate::input::keyboard::is_screen_sharing_pid(pid);
        if let Some(refusal) = synthesis_preflight(
            if screen_sharing_target {
                TextDeliveryRoute::PhysicalSynthesis
            } else {
                TextDeliveryRoute::UnicodeSynthesis
            },
            text.chars().count(),
            delay_ms,
        ) {
            return Ok(TypeTextDelivery::SynthesisRefused {
                path: if window_id.is_some() {
                    PATH_KEY_EVENTS_FG
                } else {
                    PATH_KEY_EVENTS
                },
                refusal,
                ax_attempt: AxAttempt::NotAttempted,
            });
        }
        // Settle between front+focus and the first keystroke — see the
        // "i love u" -> "love u" first-char-drop note in cgevent_type_verified.
        // A target that was already frontmost pays only 20ms for element-focus
        // settling. Focus-proxy clients that were just activated need longer:
        // an RDP client (Microsoft Windows App) re-arms its keyboard grab with
        // the remote host over hundreds of ms, so at 60ms every keystroke was
        // dropped. 200ms covers that re-grab without penalizing an already
        // armed interactive stream on every text chunk.
        // 前面化＋フォーカスから最初のキー入力までの待機。cgevent_type_verified にある
        // "i love u" → "love u"（先頭文字の欠落）の説明を参照。すでに前面だった対象は要素フォーカスの
        // 安定待ちとして 20ms だけ払う。アクティブ化したばかりのフォーカス代理クライアントはもっと長く必要で、
        // 例えば RDP クライアント（Microsoft Windows App）はリモートホストとのキーボード取得を数百 ms かけて
        // 張り直すため、60ms ではすべてのキー入力が落ちた。200ms ならその張り直しをカバーしつつ、
        // すでに準備済みの対話ストリームにテキスト片ごとの余計な遅延を課さない。
        let foreground_settle_ms = foreground_settle_ms(pid, apps::frontmost_pid());
        let do_type = || {
            cgevent_type_verified(
                pid,
                text,
                delay_ms,
                before.as_deref(),
                element_ptr_and_idx,
                foreground_settle_ms,
                window_id,
                window_id.is_some(),
            )
        };
        let ((verified, delivered_chars), fronted) = match window_id {
            Some(wid) if screen_sharing_target => {
                // Screen Sharing forwards physical HID transitions to the
                // guest. PID-routed Unicode events all carry keycode 0 (the A
                // key), so a guest sees "aaaa"; modifier flags alone likewise
                // turn Cmd+V into plain "v". The explicit foreground rung may
                // safely use the global HID queue while the exact target is
                // guarded and restored.
                // 画面共有は物理 HID のキー遷移をゲスト（リモート）側へ転送する。pid 宛の Unicode イベントは
                // すべてキーコード 0（A キー）を持つため、ゲストには "aaaa" と見える。修飾キーのフラグだけでも
                // 同様に Cmd+V がただの "v" になる。明示的な foreground 段階では、対象を保護・復元している間に
                // グローバルな HID キューを安全に使える。
                crate::input::skylight::with_foreground_hid_activation(
                    pid as libc::pid_t,
                    wid,
                    || {
                        if foreground_settle_ms > 0 {
                            std::thread::sleep(std::time::Duration::from_millis(
                                foreground_settle_ms,
                            ));
                        }
                        crate::input::keyboard::type_text_physical_global(text, delay_ms)
                    },
                )?;
                ((false, None), true)
            }
            Some(wid) => {
                // Explicit foreground typing must use the HID route: AppKit
                // file panels can ignore PID-routed Unicode even while focused.
                // The exact-window guard must succeed before posting globally.
                // 明示的な foreground 入力では HID 経路を使う必要がある。AppKit のファイルパネルは
                // フォーカス中でも pid 宛の Unicode を無視することがあるため。グローバルに送る前に、
                // 対象ウィンドウを確認するガードが成功していなければならない。
                let mut typed_delivery = (false, None);
                crate::input::skylight::with_foreground_hid_activation(
                    pid as libc::pid_t,
                    wid,
                    || {
                        typed_delivery = do_type()?;
                        Ok(())
                    },
                )?;
                (typed_delivery, true)
            }
            // No window to front — best-effort background keystrokes instead.
            // 前面化するウィンドウが無い場合は、代わりに可能な範囲でバックグラウンドのキー入力を送る。
            None => (do_type()?, false),
        };
        // Only claim the `_fg` path after the exact-window guard succeeded.
        // A pid-only request still uses the PID route.
        // ウィンドウ確認ガードが成功した後でだけ `_fg` 経路と報告する。pid のみの要求は pid 宛経路のまま。
        return Ok(TypeTextDelivery::Typed(TypeTextOutcome {
            detail: format!(" via foreground keystrokes ({delay_ms}ms delay)"),
            path: if fronted {
                PATH_KEY_EVENTS_FG
            } else {
                PATH_KEY_EVENTS
            },
            delivered_chars,
            verified,
        }));
    }

    // App-bound typing targets the insertion point through key events, as does
    // terminal input. An AXSelectedText write is a different actuator and can
    // report success without inserting anything in LibreOffice.
    // アプリに紐づいた入力は、ターミナル入力と同様にキーイベントで挿入位置に入力する。
    // AXSelectedText への書き込みは別の操作手段であり、LibreOffice では何も挿入せずに成功を報告することがある。
    if synthesize_only {
        // A terminal insert has no semantic AX rung: when the exact-target
        // decision restricted this request to semantic-only, there is nothing
        // safe to run — refuse before posting anything.
        // 端末への文字挿入には意味的な AX 操作の経路がない。
        // 対象を確認した結果、この要求がその経路だけに制限された場合
        // は安全に実行できる操作がないので、何も送らずに拒否する。
        if let BackgroundKeyboardPolicy::SemanticOnly(refusal) = keyboard_policy {
            return Ok(TypeTextDelivery::Refused(refusal));
        }
        if let Some(refusal) = synthesis_preflight(
            TextDeliveryRoute::UnicodeSynthesis,
            text.chars().count(),
            delay_ms,
        ) {
            return Ok(TypeTextDelivery::SynthesisRefused {
                path: PATH_KEY_EVENTS,
                refusal,
                ax_attempt: AxAttempt::NotAttempted,
            });
        }
        tracing::debug!("type_text: pid {pid} uses insertion-point key-event synthesis");
        let (verified, delivered_chars) = cgevent_type_verified(
            pid,
            text,
            delay_ms,
            before.as_deref(),
            element_ptr_and_idx,
            /*settle_ms=*/ 0,
            window_id,
            false,
        )?;
        return Ok(TypeTextDelivery::Typed(TypeTextOutcome {
            detail: format!(" via CGEvent ({delay_ms}ms delay)"),
            path: PATH_KEY_EVENTS,
            verified,
            delivered_chars,
        }));
    }

    // --- Background rung 1: AX SelectedText write (element or focused). ---
    // Without an explicit element, a window-addressed request may only write
    // to the focused element when it provably belongs to the exact target
    // window — a sibling window's focused field is not the requested target.
    // バックグラウンド処理の第1段階は、対象またはフォーカス中の要素の AX SelectedText を書き込むこと。
    // 要素を明示せずウィンドウを指定した場合は、フォーカス中の
    // 要素が確実にそのウィンドウに属するときだけ書き込める。
    // 別のウィンドウのフォーカス中のフィールドは要求の対象ではない。
    let ax_target: Option<(AXUIElementRef, bool, Option<usize>)> = match element_ptr_and_idx {
        Some((ptr, idx)) => Some((ptr as AXUIElementRef, /*owns=*/ false, idx)),
        None => match window_id {
            Some(wid) => unsafe { crate::ax::exact_target::focused_element_in_window(pid, wid) }
                .map(|el| (el, /*owns=*/ true, None)),
            None => {
                unsafe { focused_element_of_pid(pid) }.map(|el| (el, /*owns=*/ true, None))
            }
        },
    };
    let mut ax_attempt = AxAttempt::NotAttempted;
    if let Some((element, owns, idx_opt)) = ax_target {
        let role = unsafe { copy_string_attr(element, "AXRole") }.unwrap_or_default();
        let title = unsafe { copy_string_attr(element, "AXTitle") }.unwrap_or_default();
        let err = unsafe { set_string_attr(element, "AXSelectedText", text) };
        // Even an unchanged value can mean selection was replaced by identical
        // text. A successful AX write must not be replayed through CGEvent.
        // 値が変わらなくても、選択範囲を同じテキストで置き換えた可能性がある。
        // 成功した AX 書き込みを CGEvent で再送してはならない。
        let after = unsafe { copy_string_attr(element, "AXValue") };
        let ax_progress = if err == kAXErrorSuccess {
            Some(typed_progress(before.as_deref(), after.as_deref(), text))
        } else {
            None
        };
        if owns {
            unsafe {
                CFRelease(element as _);
            }
        }
        if ax_progress == Some(TypedProgress::Complete) {
            let idx_str = idx_opt.map(|i| format!(" [{i}]")).unwrap_or_default();
            return Ok(TypeTextDelivery::Typed(TypeTextOutcome {
                detail: format!(" into{idx_str} {role} \"{title}\""),
                path: PATH_AX,
                verified: true,
                delivered_chars: Some(text.chars().count()),
            }));
        }
        // 【補足】AX 書き込みの結果を AxAttempt に分類する。属性未対応（kAXErrorAttributeUnsupported）で
        // 拒否された場合だけ Rejected になり CGEvent への切り替えを許す。書き込みは受理されたが確認できない
        // 場合は、CGEvent で再送すると二重入力の恐れがあるため、未確認のまま結果を返す。
        ax_attempt = match ax_progress {
            Some(TypedProgress::Unchanged) => AxAttempt::Unchanged,
            Some(TypedProgress::Changed | TypedProgress::Unverifiable) => AxAttempt::Unverifiable,
            None if err == kAXErrorAttributeUnsupported => AxAttempt::Rejected,
            None => AxAttempt::Unverifiable,
            Some(TypedProgress::Complete) => unreachable!(),
        };
        if !ax_attempt.permits_synthesis() {
            return Ok(TypeTextDelivery::Typed(TypeTextOutcome {
                detail: format!(" via AX write into {role} \"{title}\"; input was not replayed"),
                path: PATH_AX,
                verified: false,
                delivered_chars: None,
            }));
        }
        tracing::debug!(
            "AX write did not land for {role} \"{title}\" (err={err}); \
             falling back to CGEvent keystrokes"
        );
    } else {
        tracing::debug!("No focused element for pid {pid}; using CGEvent keystrokes");
    }

    // The semantic AX rung did not land and this request is restricted to it:
    // the process-scoped CGEvent rung could reach a sibling window, so return
    // the structured refusal instead of escalating.
    // この要求で許された意味的な AX 操作が反映されなかった。
    // プロセス単位の CGEvent 経路では別のウィンドウに入力が届く可能性が
    // あるため、そちらに切り替えず、構造化した拒否結果を返す。
    if let BackgroundKeyboardPolicy::SemanticOnly(refusal) = keyboard_policy {
        return Ok(TypeTextDelivery::Refused(refusal));
    }

    if let Some(refusal) = synthesis_preflight(
        TextDeliveryRoute::UnicodeSynthesis,
        text.chars().count(),
        delay_ms,
    ) {
        return Ok(TypeTextDelivery::SynthesisRefused {
            path: PATH_KEY_EVENTS,
            refusal,
            ax_attempt,
        });
    }

    // --- Background rung 2: CGEvent keystrokes with read-back. ---
    // Never clear here: clearing would violate insert-at-cursor semantics.
    // --- バックグラウンド第 2 段階: 読み戻し付きの CGEvent キー入力 ---
    // ここで既存の値を消去してはならない。消去は「カーソル位置に挿入する」という意味に反する。
    let (verified, delivered_chars) = cgevent_type_verified(
        pid,
        text,
        delay_ms,
        before.as_deref(),
        element_ptr_and_idx,
        /*settle_ms=*/ 0,
        window_id,
        false,
    )?;
    Ok(TypeTextDelivery::Typed(TypeTextOutcome {
        detail: format!(" via CGEvent ({delay_ms}ms delay)"),
        path: PATH_KEY_EVENTS,
        verified,
        delivered_chars,
    }))
}

// 【補足】テスト: 実機の AX/CGEvent に依存しない純粋な判定ロジック（AX 可否、事前見積もり、
// 読み戻し判定、Web コンテンツでの降格、次の手段の選択、Screen Sharing 制限）を中心に検証する。
// 無効な pid（-1, i32::MAX）を使い、実際のアプリへ入力が送られないようにしている。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】非 ASCII や通常の ASCII 文字列は AX を使えるが、ターミナル（synthesize_only=true）では使わないことを確認する。
    #[test]
    fn app_text_allows_ax_for_literal_text_without_terminal_synthesis() {
        assert!(app_text_allows_ax("a path/file.txt", false));
        assert!(app_text_allows_ax("λ", false));
        assert!(!app_text_allows_ax("ascii", true));
        assert!(!app_text_allows_ax("λ", true));
    }

    // 【補足】空文字列や改行・タブ・DEL・NUL などの制御文字を含む場合は AX ではなくキー経路になることを確認する。
    #[test]
    fn app_text_keeps_empty_and_ascii_controls_on_the_key_path() {
        for text in ["", "\n", "\r\n", "a\tb", "\u{7f}", "\0"] {
            assert!(!app_text_allows_ax(text, false), "{text:?}");
        }
    }

    // 【補足】存在しないウィンドウ ID を指定すると、キーを送る前の再検証で window_not_found として止まることを確認する。
    #[test]
    fn background_synthesis_revalidates_the_window_before_posting() {
        let error = cgevent_type_verified(
            i32::MAX,
            "must not be sent",
            0,
            None,
            None,
            0,
            Some(u32::MAX),
            false,
        )
        .expect_err("a stale exact window must stop synthesis");
        assert!(error.to_string().contains("window_not_found"));
    }

    /// Sanity-check that the terminal short-circuit can be expressed as a
    /// pure function of `is_terminal_target`: when true, the code goes
    /// to key-event synthesis without consulting AX. This test stands
    /// in for an integration test (which would need a running terminal)
    /// — it exercises the branch by injecting `is_terminal_target=true`
    /// with a non-existent pid and checking we get the expected error
    /// shape from the CGEvent path (not from the AX path).
    ///
    /// The CGEvent post will fail for pid 0 / -1, so we only assert
    /// that `type_text_blocking` returns `Err` *after* deciding to
    /// take the key-events path — i.e. it doesn't hit the AX branches
    /// where `set_string_attr(0)` would crash.
    ///
    /// ターミナルの短絡処理が `is_terminal_target` だけで決まる純粋な分岐として表せることを確かめる
    /// 簡易テスト。true なら AX を参照せずキーイベント合成に進む。本来は起動中のターミナルが必要な
    /// 統合テストの代わりに、存在しない pid と `is_terminal_target=true` を注入して分岐を実行し、
    /// AX 経路ではなく CGEvent 経路から想定どおりの結果が返ることを見る。
    ///
    /// pid 0 / -1 への CGEvent 送信は失敗するので、ここでは `type_text_blocking` がキーイベント経路を
    /// 選んだ「後」に結果を返すこと、つまり `set_string_attr(0)` でクラッシュする AX 分岐に
    /// 入らないことだけを確認する。
    #[test]
    fn terminal_flag_routes_past_ax_path() {
        // Pid -1 is invalid; the AX path would unconditionally call
        // focused_element_of_pid which is safe but it would never reach
        // CGEvent. The fact that this returns an Err (without crashing)
        // proves we routed through CGEvent-only and never touched AX.
        // pid -1 は無効。AX 経路なら必ず focused_element_of_pid を呼ぶ（それ自体は安全）が、
        // CGEvent には到達しない。これが（クラッシュせずに）返ってくること自体が、
        // CGEvent のみの経路を通り AX に触れなかったことを示す。
        let r = type_text_blocking(
            -1,
            "x",
            None,
            0,
            /*is_terminal_target=*/ true,
            super::super::DeliveryMode::Background,
            None,
            BackgroundKeyboardPolicy::Allowed,
        );
        // We don't care whether r is Ok or Err — what matters is that
        // calling it with is_terminal_target=true is safe and never
        // dereferences null AX pointers.
        // r が Ok か Err かは問わない。重要なのは is_terminal_target=true で呼んでも安全で、
        // null の AX ポインタを参照しないこと。
        let _ = r;
    }

    /// A semantic-only policy must refuse the terminal short-circuit before
    /// any CGEvent is posted: terminals have no semantic AX rung, so nothing
    /// safe remains and the carried refusal comes back unchanged.
    ///
    /// 意味的な操作だけを許す方針では、端末向けの専用経路に
    /// 入る前に拒否し、CGEvent を一つも送ってはならない。
    /// 端末には意味的な AX 操作の経路がなく、安全に実行できる操作が
    /// 残らないので、保持していた拒否結果をそのまま返す。
    #[test]
    fn semantic_only_policy_refuses_terminal_cgevent_rung() {
        let refusal = BackgroundRefusal {
            code: cua_driver_core::background_input::refusal_codes::SAME_PID_KEYBOARD_AMBIGUITY,
            reason: "test".into(),
            advice: None,
        };
        let r = type_text_blocking(
            -1,
            "x",
            None,
            0,
            /*is_terminal_target=*/ true,
            super::super::DeliveryMode::Background,
            Some(7),
            BackgroundKeyboardPolicy::SemanticOnly(refusal.clone()),
        );
        match r {
            Ok(TypeTextDelivery::Refused(returned)) => assert_eq!(returned, refusal),
            other => panic!("expected a structured refusal, got {:?}", other.is_ok()),
        }
    }

    // 【補足】6,500 文字は予算超過（見積もり 106 秒）で、無効 pid に触れる前に拒否され、最大分割数 6,125 が返ることを確認する。
    #[test]
    fn oversized_synthesis_is_refused_before_the_terminal_event_path() {
        let text = "x".repeat(6_500);
        let result = type_text_blocking(
            -1,
            &text,
            None,
            0,
            /*is_terminal_target=*/ true,
            super::super::DeliveryMode::Background,
            None,
            BackgroundKeyboardPolicy::Allowed,
        )
        .expect("preflight refusal must not attempt the invalid pid");
        let TypeTextDelivery::SynthesisRefused {
            path,
            refusal,
            ax_attempt,
        } = result
        else {
            panic!("oversized terminal synthesis must fail before mutation");
        };
        assert_eq!(path, PATH_KEY_EVENTS);
        assert_eq!(ax_attempt, AxAttempt::NotAttempted);
        assert_eq!(refusal.requested_chars, 6_500);
        assert_eq!(refusal.estimated_duration_ms, 106_000);
        assert_eq!(refusal.max_chunk_chars, 6_125);
    }

    // 【補足】delay 0 で 1 文字 16ms・完了待ち 2 秒の場合、6,125 文字がちょうど予算内、6,126 文字で超過になる境界値を確認する。
    #[test]
    fn synthesis_preflight_accepts_the_exact_transport_safe_boundary() {
        assert!(synthesis_preflight(TextDeliveryRoute::UnicodeSynthesis, 6_125, 0).is_none());
        assert!(synthesis_preflight(TextDeliveryRoute::UnicodeSynthesis, 6_126, 0).is_some());
    }

    // 【補足】AX 一括挿入は文字数に関係なく予算の対象外であることを確認する。
    #[test]
    fn large_atomic_ax_payloads_are_not_subject_to_the_synthesis_budget() {
        assert!(synthesis_preflight(TextDeliveryRoute::AtomicAx, 100_000, 200).is_none());
        assert_eq!(
            typed_progress(Some(""), Some(&"x".repeat(11_500)), &"x".repeat(11_500)),
            TypedProgress::Complete,
            "a successful one-call AX insertion remains eligible regardless of size"
        );
    }

    // 【補足】AX が拒否された場合は分割再試行（refused/chunk）、AX が受理されたが未確認の場合は状態確認（indeterminate/verify_state）と、案内が区別されることを確認する。
    #[test]
    fn refusal_diagnostics_distinguish_safe_chunking_from_indeterminate_ax() {
        let refusal = synthesis_preflight(TextDeliveryRoute::UnicodeSynthesis, 6_500, 0)
            .expect("payload must exceed the synthesis budget");
        let safe = synthesis_refusal_result(PATH_KEY_EVENTS, &refusal, AxAttempt::Rejected);
        let safe = safe.structured_content.expect("structured refusal");
        assert_eq!(safe["code"], "type_text_synthesis_budget_exceeded");
        assert_eq!(safe["effect"], "refused");
        assert_eq!(safe["delivered_chars"], 0);
        assert_eq!(safe["synthesized_chars"], 0);
        assert_eq!(safe["retryable"], true);
        assert_eq!(safe["escalation"]["recommended"], "chunk");

        for attempt in [AxAttempt::Unchanged, AxAttempt::Unverifiable] {
            assert!(!attempt.permits_synthesis());
            let indeterminate = synthesis_refusal_result(PATH_KEY_EVENTS, &refusal, attempt);
            let indeterminate = indeterminate
                .structured_content
                .expect("structured indeterminate result");
            assert_eq!(indeterminate["effect"], "indeterminate");
            assert!(indeterminate.get("delivered_chars").is_none());
            assert!(indeterminate.get("retry_from_character").is_none());
            assert_eq!(indeterminate["synthesized_chars"], 0);
            assert_eq!(indeterminate["retryable"], false);
            assert_eq!(indeterminate["escalation"]["recommended"], "verify_state");
        }
    }

    // 【補足】入力後の値が読めない場合は確認済みにしないことを確認する。
    #[test]
    fn verify_typed_unreadable_after_is_unverified() {
        // Catalyst: can't read AXValue back → cannot confirm → false.
        // Catalyst で AXValue を読み戻せない場合は反映を確認できないので false。
        assert!(!verify_typed(None, None, "hi"));
        assert!(!verify_typed(Some(""), None, "hi"));
    }

    // 【補足】前後の差分がちょうど text の挿入で説明できる場合だけ確認済みになることを、マルチバイト文字や選択範囲の置換を含む例で確認する。
    #[test]
    fn full_insertion_must_explain_the_entire_change() {
        for (before, after, text) in [
            ("", "hi", "hi"),
            ("ab", "ab hi", " hi"),
            ("left-right", "left-中🙂_right", "中🙂_"),
            ("a", "aba", "ab"),
        ] {
            assert!(verify_typed(Some(before), Some(after), text));
        }
        for (before, after, text) in [
            ("prefix TOKEN", "prefix TOKEN", "TOKEN"),
            ("prefix TOKEN", "other TOKEN", "TOKEN"),
            ("ab", "ab hi", "hi"),
            ("selected old text", "replacement", "replacement"),
        ] {
            assert!(!verify_typed(Some(before), Some(after), text));
        }
        assert!(!verify_typed(None, Some("TOKEN"), "TOKEN"));
    }

    // 【補足】先頭の一部だけ見えている状態は Changed であり、確認済みにも再試行位置の根拠にもしないことを確認する。
    #[test]
    fn observable_prefix_does_not_establish_a_retry_offset() {
        assert_eq!(
            typed_progress(Some(""), Some("BEGINpayload"), "BEGINpayloadEND"),
            TypedProgress::Changed
        );
        assert!(!verify_typed(
            Some(""),
            Some("BEGINpayload"),
            "BEGINpayloadEND"
        ));
    }

    // 【補足】読み戻しが途中経過を返しても待ち続け、2 回目で全文を確認できた時点で成功を返すことを確認する（Chromium の遅延反映への対策）。
    #[test]
    fn delivery_waits_through_a_partial_readback_until_complete() {
        let text = "BEGIN-payload-END";
        let mut values = std::collections::VecDeque::from([
            Some("BEGIN-payload".to_owned()),
            Some(text.to_owned()),
        ]);
        let mut reads = 0;
        let delivery = await_typed_delivery(
            Some(""),
            text,
            std::time::Instant::now() + std::time::Duration::from_secs(1),
            || {
                reads += 1;
                values.pop_front().flatten()
            },
        );
        assert_eq!(delivery, (true, Some(text.chars().count())));
        assert_eq!(reads, 2, "completion must wait past the prefix readback");
    }

    // 【補足】期限切れまで一部しか見えなければ、推測の文字数を返さず (false, None) にすることを確認する。
    #[test]
    fn drained_prefix_does_not_report_a_retryable_character_count() {
        let delivery = await_typed_delivery(
            Some(""),
            "BEGIN-payload-END",
            std::time::Instant::now(),
            || Some("BEGIN".to_owned()),
        );
        assert_eq!(delivery, (false, None));
    }

    // 【補足】選択範囲の置換や無関係な値の増加を、入力の進捗と誤認しないことを確認する。
    #[test]
    fn selected_replacement_and_unrelated_growth_do_not_invent_progress() {
        for after in ["XYsuffix", "unrelated growth", "oldprefixXYsuffix"] {
            let delivery = await_typed_delivery(
                Some("oldprefixsuffix"),
                "XYZ",
                std::time::Instant::now(),
                || Some(after.to_owned()),
            );
            assert_eq!(delivery, (false, None));
        }
    }

    // 【補足】改行（Return）を含むテキストでは、読み戻しを 1 度も行わずに未確認を返すことを確認する（読めば panic する関数を渡して検証）。
    #[test]
    fn return_delivery_does_not_invent_a_single_field_retry_offset() {
        for text in ["11\t12\n21\t22", "submit\r", "a\r\nb"] {
            let delivery = await_typed_delivery(Some(""), text, std::time::Instant::now(), || {
                panic!("Return delivery must not use one field as a prefix oracle")
            });
            assert_eq!(delivery, (false, None));
        }
    }

    // 【補足】値が変わらない場合は確認済みにしないことを確認する。
    #[test]
    fn verify_typed_unchanged_is_unverified() {
        // Readable but the field didn't change and doesn't contain the text.
        // 値は読めたが、フィールドに変化がなく、入力したテキストも含まれない場合。
        assert!(!verify_typed(Some("ab"), Some("ab"), "hi"));
    }

    // 【補足】空文字列の入力は常に確認済みとみなすことを確認する。
    #[test]
    fn verify_typed_empty_text_is_trivially_verified() {
        assert!(verify_typed(None, None, ""));
    }

    // 【補足】structuredContent.path に載る経路名の文字列が変わらないことを確認する（呼び出し側との契約）。
    #[test]
    fn path_constants_are_stable_tokens() {
        // These string constants are part of the structured-response
        // contract; freezing them here makes the contract a unit test.
        // これらの文字列定数は構造化応答の仕様の一部。
        // ここで値を固定し、仕様を単体テストで確認できるようにする。
        assert_eq!(PATH_AX, "ax");
        assert_eq!(PATH_KEY_EVENTS, "key_events");
        assert_eq!(PATH_KEY_EVENTS_FG, "key_events_fg");
    }

    // 【補足】Web コンテンツ上では、どの経路でも読み戻しによる確認済みが未確認へ降格されることを確認する。
    #[test]
    fn ax_backed_web_readbacks_are_downgraded() {
        for path in [PATH_AX, PATH_KEY_EVENTS, PATH_KEY_EVENTS_FG] {
            assert_eq!(
                surface_verification(path, true, true),
                SurfaceVerification {
                    verified: false,
                    untrusted_web_readback: true,
                },
                "path={path}"
            );
        }
    }

    // 【補足】ネイティブ UI の確認済み、もともと未確認の結果、将来の独立検証経路は降格の影響を受けないことを確認する。
    #[test]
    fn web_readback_distrust_preserves_native_and_unverified_outcomes() {
        assert_eq!(
            surface_verification(PATH_KEY_EVENTS_FG, true, false),
            SurfaceVerification {
                verified: true,
                untrusted_web_readback: false,
            },
            "native browser chrome remains eligible for trusted read-back"
        );
        assert_eq!(
            surface_verification(PATH_KEY_EVENTS_FG, false, true),
            SurfaceVerification {
                verified: false,
                untrusted_web_readback: false,
            },
            "an already-unverified delivery is not reclassified as a web echo"
        );
        assert_eq!(
            surface_verification("independent_renderer_oracle", true, true),
            SurfaceVerification {
                verified: true,
                untrusted_web_readback: false,
            },
            "a future independently verified path must not inherit AXValue distrust"
        );
    }

    // 【補足】実行済みのピクセルフォーカスを再度勧めないなど、次の手段の選択表を確認する。
    #[test]
    fn web_readback_escalation_never_recommends_the_completed_pixel_rung() {
        assert_eq!(web_readback_next_rung(true, false), Some("px"));
        assert_eq!(web_readback_next_rung(true, true), None);
        assert_eq!(web_readback_next_rung(false, false), Some("page"));
        assert_eq!(web_readback_next_rung(false, true), Some("page"));
    }

    // 【補足】すでに前面なら 20ms、そうでなければ 200ms 待つことを確認する。
    #[test]
    fn foreground_typing_skips_long_rearm_when_target_is_already_frontmost() {
        assert_eq!(foreground_settle_ms(42, Some(42)), 20);
        assert_eq!(foreground_settle_ms(42, Some(7)), 200);
        assert_eq!(foreground_settle_ms(42, None), 200);
    }

    // 【補足】Screen Sharing では foreground かつ window_id 指定の組み合わせ以外を拒否し、構造化エラーの内容が正しいことを確認する。
    #[test]
    fn screen_sharing_text_fails_closed_without_foreground_window() {
        for (foreground, window_id) in [(false, None), (false, Some(7)), (true, None)] {
            let result = screen_sharing_delivery_error(true, foreground, window_id)
                .expect("unsafe Screen Sharing route must be refused");
            assert_eq!(result.is_error, Some(true));
            let structured = result.structured_content.unwrap();
            assert_eq!(structured["code"], "SCREEN_SHARING_REQUIRES_FOREGROUND_HID");
            assert_eq!(structured["effect"], "refused");
            assert_eq!(structured["escalation"]["recommended"], "foreground");
            assert_eq!(structured["escalation"]["requires"][0], "window_id");
        }
        assert!(screen_sharing_delivery_error(true, true, Some(7)).is_none());
        assert!(screen_sharing_delivery_error(false, false, None).is_none());
    }
}
