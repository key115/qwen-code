use async_trait::async_trait;
use core_foundation::base::CFRelease;
use cua_driver_contract::PressKeyInput;
use cua_driver_core::{
    action_record::{
        ActionEffect, ActionEvidence, ActionExecutionRecord, ActionTransport, ActualDelivery,
        EvidenceKind, RequestedDelivery,
    },
    protocol::ToolResult,
    tool::{Tool, ToolDef},
    tool_args::parse_typed_projection,
};
use libc;
use serde_json::Value;
use std::sync::Arc;

use crate::apps;
use crate::ax::bindings::{
    copy_bool_attr, copy_string_attr, focused_element_of_pid, AXUIElementRef,
};
use crate::focus_guard;
use crate::window_change_detector::WindowChangeDetector;

use super::ToolState;

// 【補足】このファイルの役割: MCP ツール `press_key`（単一キーの押下・解放。修飾キー併用可）の macOS 実装。
// 送り方（delivery_mode）は click / type_text / hotkey と共通の段階（ladder）に従う:
//   - background（既定）: ウィンドウを前面に出さず、対象プロセス（pid）宛てにキーイベントを投稿する
//   - foreground: 対象ウィンドウを一時的に最前面にして本物の HID キー入力を送り、元の前面アプリに戻す
//   - scope=desktop（pid/window_id なし）: 現在の最前面アプリへ HID で送る
// キーが「効いた」かは、送信前後で同じ AX 要素の値/選択状態が変わったか（AX オラクル）でのみ確定させる。
// 変化を確認できなければ失敗ではなく effect=unverifiable として返す。
// 登録元: tools/mod.rs。関連: tools/mod.rs の gate_background_window_action / focus_by_pixel、
// input/keyboard.rs（キーイベント生成）、input/skylight.rs（バックグラウンド/前面の配送）。

pub struct PressKeyTool {
    state: Arc<ToolState>,
}

impl PressKeyTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

// 【補足】キー送信前後に比較する AX 要素の状態。value=AXValue（テキスト欄の内容など）、
// selected=AXSelected（チェック・選択状態）。どちらかが変われば「キーが効いた」と判断する。
#[derive(Clone, Debug, Eq, PartialEq)]
struct AxKeyState {
    value: Option<String>,
    selected: Option<bool>,
}

// 【補足】送信結果の 3 分類。Confirmed=AX で変化を確認 / Unverifiable=送信は試みたが効果を確認できない /
// Failed=送信自体に失敗。Rust の enum はデータを持てる（Failed がエラーを保持）点が Java の enum と異なる。
#[derive(Debug)]
enum PressKeyDeliveryOutcome {
    Confirmed,
    Unverifiable,
    Failed(anyhow::Error),
}

fn map_delivery_outcome(result: anyhow::Result<bool>) -> PressKeyDeliveryOutcome {
    match result {
        Ok(true) => PressKeyDeliveryOutcome::Confirmed,
        Ok(false) => PressKeyDeliveryOutcome::Unverifiable,
        Err(error) => PressKeyDeliveryOutcome::Failed(error),
    }
}

// 【補足】kill(pid, 0) はシグナルを送らずにプロセスの存在だけを調べる UNIX の定番イディオム。
// 0 なら存在、EPERM（権限なし）でも存在はしている。それ以外（ESRCH 等）は既に終了しているとみなし、送信前に失敗させる。
fn validate_post_target(pid: i32) -> anyhow::Result<()> {
    if pid <= 0 {
        anyhow::bail!("target pid {pid} is invalid");
    }
    // Both SLEventPostToPid and CGEventPostToPid are void APIs. A successful
    // call proves only that the request was accepted for posting, not that the
    // target consumed it. Reject the one positive pre-post failure oracle macOS
    // exposes: a process that no longer exists. EPERM still proves liveness.
    // SLEventPostToPid と CGEventPostToPid はどちらも戻り値がない。呼び出し
    // が成功しても送信要求を受け付けたことしか分からず、対象が処理したこと
    // は確認できない。macOS で送信前に失敗を確定できるのは、プロセスがすでに
    // 存在しない場合なので、これを拒否する。EPERM ならプロセスはまだ存在する。
    let status = unsafe { libc::kill(pid, 0) };
    if status == 0 {
        return Ok(());
    }
    let error = std::io::Error::last_os_error();
    if error.raw_os_error() == Some(libc::EPERM) {
        Ok(())
    } else {
        anyhow::bail!("target pid {pid} is not available for event posting: {error}")
    }
}

// 【補足】要素の AX 状態を読み取る。Web コンテンツ（ブラウザの Web エリア）内の要素は AX の値が
// 信頼できない・反映が遅いため対象外（None）にし、誤った確認を避ける。値も選択状態も取れなければ None。
fn read_ax_key_state(pid: i32, window_id: Option<u32>, element_ptr: usize) -> Option<AxKeyState> {
    if super::type_text::target_in_web_area(pid, Some((element_ptr, None)), window_id) {
        return None;
    }
    let element = element_ptr as AXUIElementRef;
    let state = AxKeyState {
        value: unsafe { copy_string_attr(element, "AXValue") },
        selected: unsafe { copy_bool_attr(element, "AXSelected") },
    };
    (state.value.is_some() || state.selected.is_some()).then_some(state)
}

// 【補足】キー送信を「前後の AX 状態比較」で包む関数（オラクル=判定役）。手順:
//   1. 比較対象の要素を決める。明示指定があればそれ、無ければウィンドウ/プロセスのフォーカス中の要素
//      （後者は自分で取得したので owns_element=true とし、最後に CFRelease で解放する）
//   2. 送信前の状態を読む → dispatch() でキーを送る → 少し待って送信後の状態を読む
//   3. 同じ要素で値か選択状態が変わっていれば Ok(true)、変化なし・読めなければ Ok(false)、送信失敗は Err
fn dispatch_with_ax_oracle(
    pid: i32,
    window_id: Option<u32>,
    explicit_element_ptr: Option<usize>,
    dispatch: impl FnOnce() -> anyhow::Result<()>,
) -> anyhow::Result<bool> {
    let (element_ptr, owns_element) = match explicit_element_ptr {
        Some(ptr) => (Some(ptr), false),
        None => unsafe {
            match window_id {
                Some(wid) => crate::ax::exact_target::focused_element_in_window(pid, wid),
                None => focused_element_of_pid(pid),
            }
        }
        .map(|element| (Some(element as usize), true))
        .unwrap_or((None, false)),
    };
    let before = element_ptr.and_then(|ptr| read_ax_key_state(pid, window_id, ptr));
    let result = dispatch();
    // Native controls normally publish their new value/selection on the next
    // run-loop turn. Keep this bounded and reuse the exact retained element so
    // a focus move cannot become false confirmation from a different control.
    // ネイティブコントロールは通常、新しい値や選択状態をランループの次の反復で
    // 公開する。待機に上限を設け、参照を保持した同じ要素を再利用する。これにより、
    // フォーカスが移った後に別のコントロールの状態を成功の裏付けと取り違えない。
    if before.is_some() {
        std::thread::sleep(std::time::Duration::from_millis(60));
    }
    let after = element_ptr.and_then(|ptr| read_ax_key_state(pid, window_id, ptr));
    if owns_element {
        if let Some(ptr) = element_ptr {
            unsafe { CFRelease(ptr as _) };
        }
    }
    result?;
    Ok(matches!((before, after), (Some(before), Some(after)) if ax_state_changed(&before, &after)))
}

// 【補足】前後の両方で値が取れていて異なる、または選択状態が取れていて異なる場合だけ「変化あり」。
// 片方が None の場合は判断材料が無いので変化とみなさない。
fn ax_state_changed(before: &AxKeyState, after: &AxKeyState) -> bool {
    matches!((&before.value, &after.value), (Some(before), Some(after)) if before != after)
        || matches!((before.selected, after.selected), (Some(before), Some(after)) if before != after)
}

// 【補足】実行記録を作る。確認できたら証拠は AccessibilityReadback（AX 読み戻し）、
// できなければ NativeApiResult（イベントを生成して投稿を試みた事実）を記録する。
// 経路（transport）は foreground なら HID、background なら PID 宛て投稿。
fn action_record(confirmed: bool, foreground: bool) -> ActionExecutionRecord {
    let effect = if confirmed {
        ActionEffect::Confirmed
    } else {
        ActionEffect::Unverifiable
    };
    let transport = if foreground {
        ActionTransport::MacosCgEventHid
    } else {
        ActionTransport::MacosCgEventPid
    };
    let requested = if foreground {
        RequestedDelivery::Foreground
    } else {
        RequestedDelivery::Background
    };
    let actual = if foreground {
        ActualDelivery::Foreground
    } else {
        ActualDelivery::Background
    };
    let mut record =
        ActionExecutionRecord::builder(effect, transport, requested).actual_delivery(actual);
    if confirmed {
        record = record.evidence(ActionEvidence {
            kind: EvidenceKind::AccessibilityReadback,
            detail: "the same native AX element changed value or selection after the key post"
                .into(),
        });
    } else {
        record = record.evidence(ActionEvidence {
            kind: EvidenceKind::NativeApiResult,
            detail: if foreground {
                "the key events were constructed and the foreground HID post was attempted".into()
            } else {
                "the key events were constructed and the PID-routed post was attempted".into()
            },
        });
    }
    record.build().expect("press_key record is valid")
}

// 【補足】送信失敗時のエラー結果（構造化コード delivery_failed 付き）。呼び出し側が機械的に判別できるようにする。
fn delivery_failed(error: impl std::fmt::Display) -> ToolResult {
    let message = format!("press_key delivery failed: {error}");
    ToolResult::error(&message).with_structured(serde_json::json!({
        "code": "delivery_failed",
        "message": message,
    }))
}

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "press_key".into(),
        description: "Press and release a single key. Follows the same `delivery_mode` ladder as click/type_text \
            — it does NOT raise the window by default:\n\
            • `background` (default): post to the pid WITHOUT fronting/raising — the \
              auth-message path (Chromium-safe). With element_index it focuses that AX \
              element first. `window_id` only targets; it does not raise.\n\
            • `foreground`: guard and briefly front the exact window, focus an addressed AX \
              element when supplied, send a genuine HID key transition so Chromium content, \
              inline editors, and native menu equivalents receive it, then restore prior \
              frontmost. Requires window_id.\n\n\
            A key press is confirmed only when a bounded native AX value/selection read-back \
            changes on the same control. Otherwise a successfully attempted post remains \
            effect:\"unverifiable\" without implying delivery failure or recommending foreground. \
            Key names: return, tab, escape, up/down/left/right, space, delete, \
            home, end, pageup, pagedown, f1-f12, plus any letter or digit. \
            Modifiers array: cmd, shift, option/alt, ctrl, fn.".into(),
        input_schema: serde_json::json!({
            "type": "object",
            "required": ["key"],
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "pid": { "type": "integer" },
                "key": { "type": "string", "description": "Key name: return, tab, escape, up, down, etc." },
                "modifiers": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Modifier keys: cmd, shift, option/alt, ctrl, fn."
                },
                "window_id": { "type": "integer", "description": "Target window. Required for delivery_mode:\"foreground\". Does NOT itself raise the window — raising is gated on delivery_mode." },
                "element_index": cua_driver_core::tool_schema::element_index_schema(),
                "element_token": cua_driver_core::tool_schema::element_token_schema(),
                "snapshot_id": cua_driver_core::tool_schema::snapshot_id_schema(),
                "x": { "type": "number", "description": "Screenshot-pixel X — the element px action form: pixel-click there to focus, then send the key. Use when the key must go to a Chromium/Electron surface the AX path can't focus. Pass with y, no element_index." },
                "y": { "type": "number", "description": "Screenshot-pixel Y (see x)." },
                "scope": { "type": "string", "enum": ["window", "desktop"], "default": "window", "description": "Use desktop with no pid/window_id to send the key to the frontmost application." },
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

#[async_trait]
impl Tool for PressKeyTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        // 【補足】処理の大きな流れ:
        //   1. scope=desktop かつ pid/window_id なし → 最前面アプリへ HID で送って終了
        //   2. pid・key・修飾キーの取得、element_token / element_index から対象要素とウィンドウを解決
        //   3. プロセス存在確認、"+" の変換、delivery_mode の判定、引数の組み合わせ検証
        //   4. 事前フォーカス対象要素の参照を確保 → バックグラウンド入力の可否判定（リース取得）
        //   5. 座標指定ならその位置をクリックしてフォーカス
        //   6. フォーカス奪取の抑制とウィンドウ変化の検出で囲んで、AX オラクル付きでキーを送信
        //   7. 結果（確認済み/検証不能/失敗）とウィンドウ変化の要約を返す
        if args.opt_str("scope").as_deref() == Some("desktop")
            && args.get("pid").is_none()
            && args.get("window_id").is_none()
        {
            let input = match parse_typed_projection::<PressKeyInput>("press_key", &args) {
                Ok(input) => input,
                Err(result) => return result,
            };
            let key = input.key;
            let modifiers = input.modifiers.unwrap_or_default();
            let key_for_input = key.clone();
            let result = tokio::task::spawn_blocking(move || {
                let modifier_refs: Vec<&str> = modifiers.iter().map(String::as_str).collect();
                crate::input::keyboard::press_key_global(&key_for_input, &modifier_refs)
            })
            .await;
            return match result {
                Ok(Ok(())) => ToolResult::text(format!("Pressed '{key}' on the desktop."))
                    .with_structured(serde_json::json!({
                        "scope": "desktop",
                        "path": "hid",
                        "effect": "unverifiable"
                    })),
                Ok(Err(error)) => ToolResult::error(format!("desktop press_key failed: {error}")),
                Err(error) => ToolResult::error(format!("desktop press_key task failed: {error}")),
            };
        }
        let pid = match args.require_i32("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let key_raw = match args.require_str("key") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let mut modifiers: Vec<String> = args.str_array("modifiers");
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
            "press_key",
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

        if let Err(error) = validate_post_target(pid) {
            return delivery_failed(error);
        }

        // Remap "+" / "plus" → "=" + Shift (same physical key on US layout).
        // 「+」または「plus」は、米国配列で同じ物理キーを
        // 使う「=」と Shift の組み合わせに変換する。
        let key = if key_raw == "+" || key_raw == "plus" {
            if !modifiers.iter().any(|m| m.eq_ignore_ascii_case("shift")) {
                modifiers.push("shift".to_string());
            }
            "=".to_string()
        } else {
            key_raw.clone()
        };
        let display_key = key_raw.clone();
        // delivery_mode gates the raise: background (default) never fronts the
        // window (auth-envelope post, even with window_id); foreground is the
        // explicit guarded HID rung. Matches click/type_text/hotkey.
        // 前面に出すかどうかは delivery_mode で決まる。既定の background は window_id を
        // 指定しても認証用エンベロープで送るだけで、対象を前面に出さない。foreground は
        // ガード付き HID を明示的に選ぶ経路であり、click、type_text、hotkey と同様である。
        let delivery_mode = super::DeliveryMode::parse(args.opt_str("delivery_mode").as_deref());
        let fg = delivery_mode.is_foreground();

        // Argument-shape errors are reported before any gating or retained
        // lookups: a malformed call must fail the same way regardless of
        // background-target state.
        // 対象の条件判定や保持済み要素の検索に入る前に、引数の形式エラーを報告する。
        // 不正な呼び出しはバックグラウンドの対象の状態にかかわらず、同じ結果で失敗する必要がある。
        let px = args.get("x").and_then(|v| v.as_f64());
        let py = args.get("y").and_then(|v| v.as_f64());
        if px.is_some() && py.is_some() && element_index.is_some() {
            return ToolResult::error(
                "Pass either element_index (ax) or x,y (px) to press_key, not both.",
            );
        }

        // Resolve the pre-focus element pointer (if requested) outside
        // the suppression closure — only the focus_element() write itself
        // needs to run under suppression, the cache lookup does not.
        // Retain out of the cache so a concurrent get_window_state can't free
        // the element before the suppressed focus below dereferences it
        // (use-after-free → daemon crash). Guard lives to method end.
        // 事前にフォーカスを移す要素が指定された場合、抑制用のクロージャーの外でそのポインターを
        // 解決する。抑制が必要なのは focus_element() の書き込みで、キャッシュの検索には不要。
        // 後続のフォーカス処理が参照する前に、並行する get_window_state が要素を解放するとデーモンが
        // クラッシュするため、キャッシュから取り出した参照をガードでメソッド終了まで保持する。
        let pre_focus_guard = if let (Some(idx), Some(wid)) = (element_index, window_id) {
            match element_cache.get_element_retained(pid, wid, idx) {
                Some(guard) => Some(guard),
                None => {
                    return ToolResult::error(format!(
                        "Element index {idx} not found. Call get_window_state first."
                    ));
                }
            }
        } else {
            None
        };
        let pre_focus_ptr: Option<usize> = pre_focus_guard.as_ref().map(|g| g.as_ptr());

        // ── Exact-target background gate (macOS background input v1) ──
        // A window-addressed background key is process-scoped transport: it
        // must prove exact delivery to the requested window (fresh AXWindows
        // membership, not minimized/hidden, no competing same-pid keyboard
        // destination, proven element ancestry) BEFORE anything is sent —
        // including the px focus click. delivery_mode:"foreground" stays the
        // caller's explicit last resort and is not gated here.
        // バックグラウンド入力で配送先を確認する（macOS バックグラウンド入力 v1）。
        // ウィンドウ宛てに指定したキーも実際にはプロセス単位で送信する。座標指定の
        // フォーカス用クリックを含めて何かを送る前に、対象が現在の AXWindows に属し、
        // 最小化も非表示もされておらず、同じ PID に競合するキー入力先がなく、要素が
        // 対象ウィンドウの配下にあることを確認する。delivery_mode が「foreground」の
        // ときは呼び出し元が明示的に選ぶ最後の手段なので、この判定の対象外となる。
        let _mutation_lease = if !fg {
            if let Some(wid) = window_id {
                match super::gate_background_window_action(
                    pid,
                    wid,
                    pre_focus_ptr,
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

        // px form: pixel-click to focus, then the key goes to the focused element.
        // Reuses click's translation + delivery_mode; after it, deliver via the
        // plain background path (the focus-click already handled fronting if fg).
        // ピクセル座標を指定した場合はその位置をクリックしてフォーカスを移し、キーを
        // フォーカス先の要素に送る。click の座標変換と delivery_mode を再利用し、
        // その後の送信には通常のバックグラウンド経路を使う。フォアグラウンド指定なら、
        // フォーカス用クリックの時点ですでに対象を前面に出している。
        let px_focus = {
            if let (Some(cx), Some(cy)) = (px, py) {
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
        // Single-key presses can fire autocomplete (Return on a search
        // box opens a results popover) or trigger menu shortcuts that
        // open windows. Wrapping mirrors the hotkey path.
        //
        // The AX focus_element() pre-write also runs inside the closure
        // so any reflex activations it triggers are caught by both the
        // wildcard snapshot suppressor and the targeted FocusGuard lease.
        // フォーカス変化の抑制（Swift の WindowChangeDetector と FocusGuard）。単一のキーでも
        // 入力候補が開いたり（検索欄で Return を押すと結果のポップオーバーが表示される）、
        // メニューショートカットでウィンドウが開いたりする。hotkey と同じ方法で処理を囲む。
        //
        // AX の focus_element() による事前の書き込みもクロージャー内で行う。
        // これをきっかけとしたアクティブ化は、対象を限定しないスナップショットで
        // の抑制と対象別の FocusGuard リースの両方で捉える。
        // 【補足】foreground 時は自分で前面化するので「前面の変化」を抑制しないスナップショットを使う。
        // with_focus_suppressed の第 1 引数は抑制対象 pid（background のときだけ対象 pid のフォーカス奪取を抑える）。
        let prior_front = apps::frontmost_pid();
        let foreground = fg && window_id.is_some();
        let snapshot = if foreground {
            WindowChangeDetector::snapshot_without_suppression(prior_front)
        } else {
            WindowChangeDetector::snapshot(prior_front)
        };

        let result = focus_guard::with_focus_suppressed(
            if foreground { None } else { Some(pid) },
            prior_front,
            "press_key.CGEvent",
            || async move {
                // Pre-focus the element under suppression so its
                // side-effects are captured by the snapshot + lease.
                // スナップショットとリースで副作用を捉えられるよう、
                // 抑制処理の中で事前に要素へフォーカスを移す。
                if let Some(element_ptr) = pre_focus_ptr {
                    let _ = tokio::task::spawn_blocking(move || {
                        crate::input::ax_actions::focus_element(element_ptr)
                    })
                    .await;
                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                }

                tokio::task::spawn_blocking(move || {
                    let m: Vec<&str> = modifiers.iter().map(String::as_str).collect();
                    // Foreground rung: keep the exact target frontmost through a genuine
                    // physical HID key down/up pair, then restore. PID-routed events without the
                    // authentication envelope reach NSMenu, but Chromium/Electron may
                    // silently discard them even while frontmost; the guarded HID route
                    // is accepted by both. Skipped when px-focus already handled the
                    // target-specific foreground transition.
                    // フォアグラウンド経路では、物理 HID のキー押下と解放を送る間、
                    // 指定されたウィンドウを最前面に保ってから元に戻す。認証用エンベロープが
                    // ない PID 宛てイベントは NSMenu には届いても、Chromium や Electron は最前面でも
                    // 黙って破棄する場合がある。ガード付き HID の経路は両方に受け付けられる。
                    // ピクセル座標指定のフォーカス処理ですでに対象を前面に出した場合は、この処理を省く。
                    if fg && !px_focus {
                        let wid = window_id.ok_or_else(|| {
                            anyhow::anyhow!(
                                "delivery_mode=foreground requires window_id for press_key"
                            )
                        })?;
                        return dispatch_with_ax_oracle(pid, window_id, pre_focus_ptr, || {
                            crate::input::skylight::with_foreground_hid_activation(
                                pid as libc::pid_t,
                                wid,
                                || {
                                    // Activation can change the first responder, so
                                    // repeat the best-effort AX focus write inside
                                    // the guarded foreground interval immediately
                                    // before the physical key transition.
                                    // アクティブ化でファーストレスポンダーが変わる場合がある。フォアグラウンドをガードして
                                    // いる間、物理キーの状態を変える直前にもう一度、可能な範囲で AX フォーカスを書き込む。
                                    if let Some(element_ptr) = pre_focus_ptr {
                                        let _ =
                                            crate::input::ax_actions::focus_element(element_ptr);
                                    }
                                    if m.is_empty()
                                        || crate::input::keyboard::is_screen_sharing_pid(pid)
                                    {
                                        // Standalone keys retain their native flags (notably
                                        // CapsLock's AlphaShift); remote forwarding also
                                        // requires the original bare event sequence.
                                        // 単独のキーは元のフラグを保持する。特に CapsLock の AlphaShift が
                                        // 該当する。リモート転送には元のままのイベント列も必要である。
                                        crate::input::keyboard::press_key_bare_global(&key, &m)
                                    } else {
                                        // Preconstructed bare base-key events do not inherit
                                        // modifiers posted later. Native apps need explicit
                                        // flags as well as the physical modifier transitions.
                                        // あらかじめ作成した基本キーのイベントには、後から送った修飾キーの状態は引き継がれない。
                                        // ネイティブアプリには修飾キーの物理的な押下・解放に加え、明示的なフラグも必要となる。
                                        crate::input::keyboard::press_key_global(&key, &m)
                                    }
                                },
                            )
                        });
                    }
                    // background (default): auth-envelope post, no raise.
                    // 既定の background では認証用エンベロープで送信し、ウィンドウを前面に出さない。
                    dispatch_with_ax_oracle(pid, window_id, pre_focus_ptr, || {
                        if !fg {
                            if let Some(wid) = window_id {
                                crate::input::skylight::prepare_background_keyboard(pid, wid)?;
                            }
                        }
                        // 【補足】キーイベントの受信先 pid を決める。Command を含むショートカット（メニュー経由で処理される）なら
                        // アプリ pid にそのまま送り、それ以外は実際にキー入力を受け取るプロセス（別プロセスの入力欄等）を AX から特定する。
                        let recipient =
                            if crate::input::keyboard::uses_application_keyboard_target(fg, &m) {
                                pid
                            } else {
                                unsafe {
                                    crate::ax::exact_target::keyboard_recipient_pid(
                                        pid,
                                        window_id,
                                        pre_focus_ptr,
                                    )
                                }?
                            };
                        crate::input::keyboard::press_key(recipient, &key, &m)
                    })
                })
                .await
            },
        )
        .await;

        // 【補足】キー押下で開いた/閉じたウィンドウ等の変化を集め、結果メッセージの末尾に添える（result_suffix）。
        let changes = super::finish_window_observation(snapshot, &args).await;

        let delivery_outcome = match result {
            Ok(result) => map_delivery_outcome(result),
            Err(error) => {
                PressKeyDeliveryOutcome::Failed(anyhow::anyhow!("posting task failed: {error}"))
            }
        };

        match delivery_outcome {
            outcome @ (PressKeyDeliveryOutcome::Confirmed
            | PressKeyDeliveryOutcome::Unverifiable) => {
                let confirmed = matches!(outcome, PressKeyDeliveryOutcome::Confirmed);
                let label = if fg {
                    " (delivery_mode:foreground)"
                } else {
                    ""
                };
                let structured = serde_json::json!({
                    "path": if fg { "key_events_fg" } else { "key_events" },
                    "verified": confirmed,
                    "effect": if confirmed { "confirmed" } else { "unverifiable" },
                });
                ToolResult::text(format!(
                    "✅ Pressed {display_key} on pid {pid}{label}.{}",
                    changes.result_suffix()
                ))
                .with_structured(structured)
                .with_action_record(action_record(confirmed, fg))
            }
            PressKeyDeliveryOutcome::Failed(error) => delivery_failed(error),
        }
    }
}

#[cfg(test)]
mod tests {
    // 【補足】テスト: 送信結果の分類、実行記録の公開形式、終了済みプロセスへの送信が型付きの失敗になることを検証する。
    use super::*;

    // 【補足】Ok(true)/Ok(false)/Err がそれぞれ Confirmed/Unverifiable/Failed に対応することを確認。
    #[test]
    fn delivery_outcome_mapper_distinguishes_confirmed_unverifiable_and_failed() {
        assert!(matches!(
            map_delivery_outcome(Ok(true)),
            PressKeyDeliveryOutcome::Confirmed
        ));
        assert!(matches!(
            map_delivery_outcome(Ok(false)),
            PressKeyDeliveryOutcome::Unverifiable
        ));
        let failed = map_delivery_outcome(Err(anyhow::anyhow!("post rejected")));
        assert!(matches!(failed, PressKeyDeliveryOutcome::Failed(_)));
    }

    // 【補足】確認できない場合も Unverifiable として返し、foreground への切り替え推奨（escalation）を付けないこと、
    // AX 変化があれば Confirmed で証拠が 1 件付くことを確認。
    #[test]
    fn accepted_without_oracle_has_no_escalation_but_ax_change_confirms() {
        let unverifiable = action_record(false, false).public_result().unwrap();
        assert_eq!(
            unverifiable.effect,
            cua_driver_contract::ActionEffect::Unverifiable
        );
        assert_eq!(
            unverifiable.delivery.unwrap().mode,
            cua_driver_contract::ActionDeliveryMode::Background
        );
        assert!(unverifiable.escalation.is_none());

        let confirmed = action_record(true, false).public_result().unwrap();
        assert_eq!(
            confirmed.effect,
            cua_driver_contract::ActionEffect::Confirmed
        );
        assert_eq!(confirmed.evidence.unwrap().len(), 1);
        assert!(confirmed.escalation.is_none());
    }

    // 【補足】すぐ終了する子プロセス（/usr/bin/true）を起動・終了待ちしてから、その pid への送信が
    // delivery_failed コード付きのエラーになることを確認。
    #[test]
    fn definitely_dead_pid_is_a_typed_delivery_failure() {
        let child = std::process::Command::new("/usr/bin/true")
            .spawn()
            .expect("spawn short-lived child");
        let pid = child.id() as i32;
        let mut child = child;
        child.wait().expect("wait for child exit");
        let failure = delivery_failed(validate_post_target(pid).unwrap_err());
        assert_eq!(failure.is_error, Some(true));
        assert_eq!(
            failure.structured_content.unwrap()["code"],
            "delivery_failed"
        );
    }
}
