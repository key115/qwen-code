//! click tool — matches the Swift reference ClickTool.swift.
//!
//! Two addressing modes:
//!
//! * **AX path** (`element_index` + `window_id`): performs AXAction on the cached
//!   element. Fires via AX RPC — the target app never needs to be frontmost.
//!   Extra behaviors vs. the naive dispatch:
//!   - AXTextField / AXTextArea: 800 ms post-click delay for WebKit DOM focus settle.
//!   - AXPopUpButton: appends the list of available options and redirects to set_value.
//!   - Advertised-action warning if the element didn't list the requested action.
//!
//! * **Pixel path** (`x`, `y`): synthesises CGEvent mouse clicks and posts them to
//!   the target pid.  `from_zoom=true` translates zoom-crop pixel coordinates back
//!   to full-window space using the most recent `zoom` context stored per-pid.
//!
//! Swift の参照実装 ClickTool.swift に合わせた click ツール。
//!
//! クリック対象を指定する方法は二つある。
//!
//! AX で指定する場合は element_index と window_id を使い、
//! キャッシュした要素に対して AXAction を実行する。
//! AX の RPC 経由なので、対象アプリが前面にある必要はない。
//! 単純に操作を送る場合との違いは次のとおり。
//! - AXTextField と AXTextArea では、クリック後に800ミリ秒待ち、
//!   WebKit の DOM のフォーカスが落ち着いてから戻る。
//! - AXPopUpButton では選択可能な項目の一覧を結果に加え、set_value を使うよう案内する。
//! - 要素が公開した操作の一覧に要求された操作がなければ警告する。
//!
//! ピクセルで指定する場合は x と y を使い、CGEvent のマウスクリックを生成して対象 PID に送る。
//! from_zoom が true なら、その PID に保存された直近の zoom の情報を
//! 使い、切り出した拡大画像のピクセル座標をウィンドウ全体の座標に戻す。

use async_trait::async_trait;
use cua_driver_contract::{ClickButton, ClickInput};
use cua_driver_core::{
    action_record::{
        ActionEffect, ActionExecutionRecord, ActionTransport, ActualDelivery, RequestedDelivery,
    },
    protocol::ToolResult,
    tool::{Tool, ToolDef},
    tool_args::parse_typed_projection,
};
use serde_json::Value;
use std::sync::Arc;

use crate::apps;
use crate::ax::bindings::{
    copy_action_names, copy_children, copy_element_attr, copy_string_attr,
    element_at_screen_position, element_screen_rect, focused_element_of_pid, is_attribute_settable,
    kAXErrorSuccess, set_bool_attr_true, AXUIElementPerformAction, AXUIElementRef,
};
use crate::focus_guard;
use crate::window_change_detector::WindowChangeDetector;
use core_foundation::base::{CFEqual, CFRelease, CFTypeRef, TCFType};

use super::ToolState;

// 【補足】このファイルの役割: MCP ツール `click` の macOS 実装（この crate で最大級のツール）。
// 登録は tools/mod.rs。double_click.rs / drag.rs / right_click 等からも共通関数
// （libreoffice_pixel_refusal、invoke_app_click など）が呼ばれる。invoke() の大まかな分岐:
//   1. app_context=true → invoke_app_click()（アプリ単位の「ネイティブ」クリック経路）。
//   2. pid/window_id なしで x,y + scope="desktop" → 画面全体座標のグローバル HID クリック。
//   3. element_token / element_index → AX 経路（AXPress 等のアクセシビリティ操作。最前面化不要）。
//   4. x,y（ウィンドウ内スクリーンショット座標）→ ピクセル経路（CGEvent を合成して対象 pid に送る）。
// 各経路で「操作先が本当に目的のウィンドウか」を確かめるバックグラウンド判定（gate）、
// フォーカス奪取の抑制（focus_guard）、エージェントカーソルのアニメーション、結果の記録
// （ActionExecutionRecord: 何を・どの経路で・効果を確認できたか）を行う。
pub struct ClickTool {
    state: Arc<ToolState>,
}

pub(super) fn libreoffice_pixel_refusal(bundle_id: Option<&str>) -> Option<ToolResult> {
    if bundle_id != Some("org.libreoffice.script") {
        return None;
    }
    // VCL's sendMouseEventToFrame reads NSEvent.mouseLocation rather than
    // the routed event's coordinates, so it can select another Calc cell.
    // LibreOffice の UI ツールキット VCL は、sendMouseEventToFrame で送られたイベントの座標ではなく
    // NSEvent.mouseLocation（実マウスの現在位置）を読むため、Calc で別のセルを選んでしまうことがある。
    // 【補足】そのため PID 宛てのピクセルクリックは送る前に拒否し（"sent": false）、AX 操作を使うよう促す。
    // 呼び出し元: このファイルのピクセル経路、double_click.rs など。
    Some(
        ToolResult::error(
            "LibreOffice PID-routed pixel clicks cannot reliably reach the requested position. \
             Use an advertised accessibility action.",
        )
        .with_structured(serde_json::json!({
            "code": "background_unavailable",
            "effect": "refused",
            "sent": false,
            "reason": "pointer_reading_toolkit",
            "toolkit": "libreoffice-vcl"
        })),
    )
}

// 【補足】AX 操作（AXPress 等）がエラーコードを返したことを表すエラー型。thiserror の derive で
// Display/Error トレイトを自動実装している（Java で Exception のサブクラスを作るのに近い）。
// AX のエラーは「実際には効いているのに失敗を返す」こともあるため、失敗と断定せず
// unconfirmed_ax_result() で「効果未確認」として報告する。
#[derive(Debug, thiserror::Error)]
#[error("{action} returned AX error {status}")]
struct UnconfirmedAxAction {
    action: &'static str,
    status: crate::ax::bindings::AXError,
}

fn unconfirmed_ax_result(
    error: &UnconfirmedAxAction,
    index: Option<usize>,
    foreground: bool,
) -> ToolResult {
    let mut result = super::ax_action_unconfirmed(error.action, index, error.status);
    if foreground {
        result.structured_content.as_mut().unwrap()["delivery_mode"] = serde_json::json!("unknown");
    }
    result.with_action_record(
        ActionExecutionRecord::builder(
            ActionEffect::Unverifiable,
            ActionTransport::MacosAxAction,
            if foreground {
                RequestedDelivery::Foreground
            } else {
                RequestedDelivery::Background
            },
        )
        .actual_delivery(if foreground {
            ActualDelivery::Unknown
        } else {
            ActualDelivery::Background
        })
        .build()
        .expect("attempted AX action has a valid uncertain record"),
    )
}

impl ClickTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

/// Focus posture for the raw pixel transport after AX hit-testing has failed.
/// （AX のヒットテストが失敗し、生のピクセル送信に切り替えたときのフォーカスの扱い方）
/// 【補足】pixel_activation_policy() で決まり、focus_guard による前面化の抑制方法を切り替える。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PixelActivationPolicy {
    /// Standard background delivery: suppress activation of the target.
    /// （標準のバックグラウンド配送: 対象アプリのアクティブ化を抑制する）
    SuppressTarget,
    /// Left-click with a concrete window: intentionally make the target
    /// AppKit-active without raising it, while suppressing every other app.
    /// （ウィンドウ指定の左クリック: 対象を前面に上げずに AppKit 上アクティブにし、他アプリのアクティブ化は抑える）
    AllowTargetWithoutRaise,
    /// Explicit foreground rung owns its brief activation and restoration.
    /// （明示的な foreground 指定: 一時的な前面化と元への復帰をその経路自身が担う）
    ForegroundAssist,
}

// 【補足】リスト行などの「選択」をピクセルクリックで行う際の座標（画面座標とウィンドウ内座標の組）。
#[derive(Clone, Copy, Debug)]
struct SelectionPixelTarget {
    screen_x: f64,
    screen_y: f64,
    window_x: f64,
    window_y: f64,
}

// 【補足】app_context クリックの実行記録を作る。使った経路（AX 操作 / HID / PID 宛て CGEvent）と、
// 要求した配送方法（前面/背面）・実際の配送方法を記録する。効果は常に Unverifiable（確認不能）。
// AX 操作を前面指定で行った場合、実際に前面化されたかは分からないので Unknown とする。
fn app_click_record(accessibility: bool, foreground: bool) -> ActionExecutionRecord {
    ActionExecutionRecord::builder(
        ActionEffect::Unverifiable,
        if accessibility {
            ActionTransport::MacosAxAction
        } else if foreground {
            ActionTransport::MacosCgEventHid
        } else {
            ActionTransport::MacosCgEventPid
        },
        if foreground {
            RequestedDelivery::Foreground
        } else {
            RequestedDelivery::Background
        },
    )
    .actual_delivery(if !foreground {
        ActualDelivery::Background
    } else if accessibility {
        ActualDelivery::Unknown
    } else {
        ActualDelivery::Foreground
    })
    .build()
    .expect("app click record is valid")
}

// 【補足】要素の矩形 rect とウィンドウの矩形 window（どちらも [x, y, 幅, 高さ]）の「重なり部分」の中心を返す。
// 例: 長い文書のテキスト領域は画面外まで伸びているので、単純な中心だとウィンドウ外を押してしまう。
// 値が NaN/無限大、幅や高さが 0 以下、重なりが無い場合は None（クリック不能）。
fn app_element_click_point(rect: [f64; 4], window: [f64; 4]) -> Option<(f64, f64)> {
    if !rect.iter().chain(window.iter()).all(|v| v.is_finite())
        || rect[2] <= 0.0
        || rect[3] <= 0.0
        || window[2] <= 0.0
        || window[3] <= 0.0
    {
        return None;
    }
    // AX text areas include offscreen document content. Their full center can
    // lie outside the window even while part of the control is visible.
    // AX のテキスト領域には、画面外の文書内容も含まれる。
    // コントロールの一部が見えていても、領域全体の中心はウィンドウ外にある場合がある。
    let left = rect[0].max(window[0]);
    let top = rect[1].max(window[1]);
    let right = (rect[0] + rect[2]).min(window[0] + window[2]);
    let bottom = (rect[1] + rect[3]).min(window[1] + window[3]);
    (right > left && bottom > top)
        .then_some((left + (right - left) / 2.0, top + (bottom - top) / 2.0))
}

// 【補足】app_context のフォアグラウンドクリック前に「この座標を押すと確かに対象ウィンドウに当たる」ことを
// 確認する安全装置（drag.rs の prepare_foreground_drag と同じ考え方）。手順:
//   1. 対象アプリのフォーカス中ウィンドウを取得し、pid と window_id が期待どおりか確認、AXRaise で前面へ。
//   2. 最大 900ms、20ms 間隔で (x, y) の AX 要素を取得し、AXParent を最大 40 段たどって対象ウィンドウの
//      子孫かを確認（ファイル選択パネルのように別ウィンドウ ID を持つ部品にも対応するため）。
//   3. 加えて最前面プロセス・フォーカス中ウィンドウが対象と一致したら Ok。期限切れならマウス入力を送らずエラー。
// CFType::wrap_under_create_rule は取得した CF オブジェクトをスコープ終了時に自動解放させるラッパー（RAII）。
fn prepare_app_pointer(pid: i32, window_id: u32, x: f64, y: f64) -> anyhow::Result<()> {
    use crate::ax::bindings::*;
    use core_foundation::base::CFType;
    use std::time::{Duration, Instant};

    unsafe {
        let app = AXUIElementCreateApplication(pid);
        anyhow::ensure!(!app.is_null(), "could not verify the app click target");
        let _app = CFType::wrap_under_create_rule(app as CFTypeRef);
        let _ = AXUIElementSetMessagingTimeout(app, 0.1);
        let window = copy_element_attr(app, "AXFocusedWindow")
            .ok_or_else(|| anyhow::anyhow!("could not read the app click target window"))?;
        let _window = CFType::wrap_under_create_rule(window as CFTypeRef);
        let mut owner = 0;
        anyhow::ensure!(
            AXUIElementGetPid(window, &mut owner) == kAXErrorSuccess
                && owner == pid
                && ax_get_window_id(window) == Some(window_id),
            "app click target window changed before delivery"
        );
        let _ = AXUIElementSetMessagingTimeout(window, 0.1);
        let _ = perform_action(window, "AXRaise");
        let system = AXUIElementCreateSystemWide();
        anyhow::ensure!(!system.is_null(), "could not verify the app click point");
        let _system = CFType::wrap_under_create_rule(system as CFTypeRef);
        let _ = AXUIElementSetMessagingTimeout(system, 0.1);
        let deadline = Instant::now() + Duration::from_millis(900);
        loop {
            let mut hit = std::ptr::null_mut();
            let status = AXUIElementCopyElementAtPosition(system, x as f32, y as f32, &mut hit);
            let mut belongs = false;
            if !hit.is_null() {
                let mut current = CFType::wrap_under_create_rule(hit as CFTypeRef);
                if status == kAXErrorSuccess {
                    // Hosted file-panel controls have a different native window
                    // ID. Only their actual AX ancestry proves the app target.
                    // ホストされたファイルパネルのコントロールは別のネイティブウィンドウ ID を持つ。
                    // どのアプリのものかを確かめるには、そのコントロールの AX 要素の親を実際にたどる必要がある。
                    for _ in 0..40 {
                        let element = current.as_concrete_TypeRef() as AXUIElementRef;
                        if CFEqual(element as CFTypeRef, window as CFTypeRef) != 0 {
                            belongs = true;
                            break;
                        }
                        let _ = AXUIElementSetMessagingTimeout(element, 0.1);
                        if copy_string_attr(element, "AXRole").as_deref() == Some("AXApplication") {
                            break;
                        }
                        let Some(parent) = copy_element_attr(element, "AXParent") else {
                            break;
                        };
                        current = CFType::wrap_under_create_rule(parent as CFTypeRef);
                    }
                }
            }
            if belongs
                && crate::input::skylight::front_process_matches(pid, window_id) == Some(true)
                && focused_window_id_of_pid(pid) == Some(window_id)
            {
                return Ok(());
            }
            anyhow::ensure!(
                Instant::now() < deadline,
                "app click point did not belong to the exact target window; no mouse input was sent"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

// 【補足】クリック前後の AXSelected（選択状態）を比べて「選択できた」と確認できるか判定する。
// - 修飾キーなし: クリック後に選択されていれば成功。
// - 修飾キーあり（cmd/shift で複数選択）: 選択状態が変化し、かつ既に選ばれていた他の行が保たれていること。
//   修飾キーが効かず普通のクリックになると他の選択が外れるので、それを失敗として検出できる。
fn selection_readback_confirms(
    before: bool,
    after: bool,
    has_modifiers: bool,
    prior_selected_peers_preserved: bool,
) -> bool {
    if has_modifiers {
        after != before && prior_selected_peers_preserved
    } else {
        after
    }
}

// 【補足】要素が公開している AX 操作のうち、クリック相当として使うものを選ぶ（AXPick を AXPress より優先）。
fn preferred_click_action(actions: &[String]) -> Option<&'static str> {
    ["AXPick", "AXPress"]
        .into_iter()
        .find(|candidate| actions.iter().any(|action| action.as_str() == *candidate))
}

fn is_editable_focus_role(role: &str) -> bool {
    matches!(role, "AXComboBox" | "AXTextField")
}

// 【補足】選択状態の読み戻し（read-back）のタイミング設定: 最大 500ms 待つ、25ms ごとに確認、
// 最初に 200ms 落ち着くのを待つ、成功を観測したら 250ms 後にもう一度確認して安定を確かめる。
// 使用箇所はこのファイル後半の選択読み戻しループ（AX 経路のピクセル選択フォールバック）。
const SELECTION_READBACK_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(500);
const SELECTION_READBACK_POLL: std::time::Duration = std::time::Duration::from_millis(25);
const SELECTION_READBACK_SETTLE: std::time::Duration = std::time::Duration::from_millis(200);
const SELECTION_READBACK_STABILITY: std::time::Duration = std::time::Duration::from_millis(250);

fn pixel_activation_policy(
    button: &str,
    effective_foreground: bool,
    has_window: bool,
) -> PixelActivationPolicy {
    if effective_foreground {
        PixelActivationPolicy::ForegroundAssist
    } else if button == "left" && has_window {
        PixelActivationPolicy::AllowTargetWithoutRaise
    } else {
        PixelActivationPolicy::SuppressTarget
    }
}

/// Return the prior foreground pid that should be restored after a raw
/// background pixel click.
///
/// This decision deliberately depends on observed application state rather
/// than the private focus recipe's return value. The recipe can be unavailable
/// or partially fail while the raw click still makes the target AppKit-active;
/// in that case the allow-target suppression lease will not restore it for us.
///
/// 日本語
/// 背面へのピクセルクリックの後に、元に戻すべき「直前の最前面アプリ」の pid を返す。
///
/// この判断は、非公開のフォーカス操作手順（private focus recipe）の戻り値ではなく、実際に観測した
/// アプリの状態に基づく。その手順は使えなかったり一部失敗したりしても、生のクリック自体で対象が
/// AppKit 上アクティブになることがある。その場合、allow-target の抑制リースは元に戻してくれない。
/// 【補足】AllowTargetWithoutRaise ポリシーで、もともと前面でなかった対象がクリック後に前面になっていたら、
/// 元の最前面アプリ（prior_front）を返して呼び出し側に復帰させる。それ以外は None（何もしない）。
fn background_pixel_restore_pid(
    activation_policy: PixelActivationPolicy,
    prior_front: Option<i32>,
    target_pid: i32,
    observed_front: Option<i32>,
) -> Option<i32> {
    if activation_policy == PixelActivationPolicy::AllowTargetWithoutRaise
        && prior_front != Some(target_pid)
        && observed_front == Some(target_pid)
    {
        prior_front
    } else {
        None
    }
}

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "click".into(),
        description:
            "Click against a target pid. **Prefer `element_token` over pixel \
             coordinates** — the token works on backgrounded / minimized / hidden / \
             off-Space windows, identifies one exact snapshot element, and tells \
             you what you're clicking via the cached element's role + label. Reach for \
             `x, y` only when the target is a canvas / video / WebGL / custom-drawn surface \
             that doesn't appear in the AX tree.\n\n\
             Two addressing modes:\n\n\
             - element_token, or element_index + snapshot_id (from get_window_state): AX action path. \
               Works on backgrounded/hidden windows. No cursor move, no focus steal. \
               The snapshot cache is scoped per (pid, window_id) and is replaced by the \
               next snapshot of the same window — re-snapshot every turn before clicking.\n\n\
             - x, y (window-local screenshot pixels, top-left origin of the PNG returned \
               by get_window_state): CGEvent path. Synthesizes mouse events and posts to \
               pid. Use modifier for cmd/shift/option/ctrl. Needs a visible on-screen \
               window to anchor the conversion.\n\n\
             button: \"left\" (default), \"right\", or \"middle\". Defaults to left so the \
             field is fully back-compat — omit it and you get the legacy left-click behaviour. \
             Pixel path: routes through the CGEvent left/right/middle mouse-button primitives. \
             AX path: \"right\" maps to AXShowMenu (same surface as the dedicated `right_click` \
             tool); \"middle\" has no AX equivalent and falls back to a pixel middle-click at the \
             element's center.\n\
             action: press (default), show_menu, pick, confirm, cancel, open.\n\
             from_zoom: set true after a zoom call to auto-translate zoom-image pixel \
             coordinates to full-window space."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            // `pid` is conditionally required — needed for window/element clicks
            // but omitted for windowless `scope:"desktop"` clicks — so it is NOT
            // in `required`; the code validates it with a clear error when needed.
            // (Keeps the contract consistent across platforms; see
            // cua_driver_core::tool_schema.)
            // ウィンドウまたは要素を指定したクリックには pid が必要だが、
            // scope が desktop でウィンドウを指定しない場合は省略する。
            // そのためスキーマの required に含めず、必要な場合はコードで検証し、分かりやすいエラーを返す。
            // プラットフォーム間で仕様をそろえるため。
            // cua_driver_core::tool_schema を参照。
            "required": [],
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "pid":           { "type": "integer", "description": "Target process ID." },
                "window_id":     { "type": "integer", "description": "Target window ID. Required for element_index. Optional when element_token is supplied (the token carries it)." },
                "element_index": cua_driver_core::tool_schema::element_index_schema(),
                "element_token": cua_driver_core::tool_schema::element_token_schema(),
                "snapshot_id": cua_driver_core::tool_schema::snapshot_id_schema(),
                "x":             { "type": "number",  "description": "X in screenshot pixels. A window target uses the get_window_state PNG; a desktop target uses the native get_desktop_state PNG. The driver reverses Retina backing scale and any window-image downscale." },
                "y":             { "type": "number",  "description": "Y in screenshot pixels from the image selected by target." },
                "action":        { "type": "string",  "description": "AX action: press, show_menu, pick, confirm, cancel, open." },
                "button":        {
                    "type": "string",
                    "enum": ["left", "right", "middle"],
                    "description": "Mouse button. Default: \"left\" — omit for legacy left-click behaviour. Pixel path uses the matching CGEvent primitive; AX path maps \"right\" to AXShowMenu and falls back to a pixel middle-click at the element's center for \"middle\"."
                },
                "count":         { "type": "integer", "description": "Click count (pixel path only). Default 1." },
                "app_context": { "type": "boolean", "description": "Use app-bound native click routing." },
                "modifier": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Modifier keys: cmd, shift, option/alt, ctrl."
                },
                "from_zoom": {
                    "type": "boolean",
                    "description": "When true, x and y are in the last zoom image for this pid; driver translates back to full-window coordinates."
                },
                "debug_image_out": {
                    "type": "string",
                    "description": "Optional file path. When set on a pixel-addressed click, captures a fresh screenshot, draws a red crosshair at (x, y), and writes the PNG. Use to verify coordinate spaces. Requires window_id; incompatible with from_zoom."
                },
                "delivery_mode": {
                    "type": "string",
                    "enum": ["background", "foreground"],
                    "description": "Best-effort-background ladder rung (default \"background\"). \"background\": perform the AX action or post the CGEvent without fronting. \"foreground\": briefly front the window, act, let transient UI settle, then restore the prior frontmost app. Requires window_id. Modified clicks require \"foreground\" so macOS observes physical modifier-key state. A generic click has no independent postcondition read-back, except selection of list-like AX rows whose AXSelected state can be confirmed; otherwise confirm the effect from a fresh state snapshot. Use the agent loop: background AX (element_index) → snapshot → background pixel (x/y) → snapshot → delivery_mode:\"foreground\"."
                },
                "scope": {
                    "type": "string",
                    "enum": ["window", "desktop"],
                    "description": "Coordinate frame for a windowless screen-absolute click (default \"window\"). Pass \"desktop\" when sending x,y with NO pid/window_id — the coordinates are then true screen pixels (read from get_desktop_state with scope=\"desktop\"). Per-call; not a setting."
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

#[async_trait]
impl Tool for ClickTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;

        // 【補足】app_context=true はアプリ単位のクリック経路（このファイル後半の invoke_app_click）へ丸ごと委譲する。
        if args.bool_or("app_context", false) {
            return invoke_app_click(Arc::clone(&self.state), args).await;
        }

        // ── Window-less screen-absolute branch (scope="desktop") ──────
        // x,y given with NO pid and NO window_id → the coordinates are TRUE
        // SCREEN pixels. This is the foreground, vision-driven desktop-scope
        // path, the macOS peer of the Windows WindowFromPoint click. Gate on the
        // effective scope: under "window" return a structured
        // `desktop_scope_disabled` error (same contract as Windows) rather than
        // silently treating window-local pixels as screen pixels.
        // scope が desktop でウィンドウを指定しない、画面の絶対座標による操作。
        // pid も window_id も指定せず x と y を渡す場合は、画面上のピクセル座標として扱う。
        // 画面を見て前面で操作するデスクトップ向けの経路で、
        // Windows の WindowFromPoint によるクリックに相当する。
        // 実効スコープが window であれば、ウィンドウ内の座標を画面座標とみなさず、
        // Windows と同じく構造化した desktop_scope_disabled エラーを返す。
        let has_pid = args.get("pid").map(|v| !v.is_null()).unwrap_or(false);
        let has_window_id = args.get("window_id").map(|v| !v.is_null()).unwrap_or(false);
        let has_xy = args.get("x").map(|v| v.is_number()).unwrap_or(false)
            && args.get("y").map(|v| v.is_number()).unwrap_or(false);
        if has_xy && !has_pid && !has_window_id {
            // `scope` is a per-call param now (default "window"); pass
            // scope="desktop" to enable screen-absolute clicks.
            // scope は呼び出し単位の引数で、既定は window。
            // 画面の絶対座標を指定してクリックするには desktop を渡す。
            let scope = args.str_or("scope", "window");
            if scope != "desktop" {
                return ToolResult::error(
                    "click: x,y given with no pid/window_id, but scope is \"window\". \
                     Screen-absolute clicks require desktop scope. Pass scope=\"desktop\" \
                     (and use get_desktop_state with scope=\"desktop\" to read true \
                     screen pixels) first."
                        .to_string(),
                )
                .with_structured(serde_json::json!({
                    "code": "desktop_scope_disabled",
                    "scope": scope,
                    "suggestion": "pass scope=\"desktop\"",
                }));
            }
            let input = match parse_typed_projection::<ClickInput>("click", &args) {
                Ok(input) => input,
                Err(result) => return result,
            };
            let sx_shot = input.x;
            let sy_shot = input.y;
            // ── Desktop-screenshot pixels → logical screen points ──────────────
            // The vision invariant: the pixel an agent reads off the screenshot it
            // was handed is the pixel that gets clicked. `get_desktop_state`
            // returns the display at NATIVE pixels (e.g. 3024×1964 on a 2× Retina
            // display whose logical size is 1512×982), but everything below — the
            // window-under-point hit test (logical CGWindow bounds), the cursor
            // warp, and the CGEvent post — operates in LOGICAL screen points. So
            // x,y arrive in desktop-SCREENSHOT space (what the agent reads off the
            // PNG) and must be divided by the screenshot↔logical ratio, or a
            // center-pixel pick warps to the corner (off by the backing scale).
            //
            // Derive the ratio the same way `get_desktop_state` reports it: native
            // screenshot width / logical screen width. This is robust even when
            // CGDisplayPixelsWide under-reports the backing scale (it returns the
            // scaled-mode point width on some Retina configs → a bogus 1.0).
            // デスクトップのスクリーンショットのピクセル座標を、画面上の論理座標に変換する。
            // エージェントが渡された画像上で選んだ点と、実際のクリック位置を一致させるため。
            // get_desktop_state はディスプレイの物理ピクセル数で画像を返す。
            // たとえば論理サイズが1512×982の2倍 Retina なら3024×1964。
            // 一方、その下で行う位置のヒットテスト（CGWindow の論理矩形）、
            // カーソルの移動、CGEvent の送信にはすべて画面の論理ポイントを使う。
            // x と y は PNG から読んだ座標なので、画像と論理座標の倍率で割る必要がある。
            // 換算しないと、中央を選んだはずが倍率分ずれて隅に移動してしまう。
            //
            // get_desktop_state と同じく、スクリーンショットの物理ピクセル幅を画面の論理幅で割って倍率を求める。
            // Retina の一部の設定では CGDisplayPixelsWide がスケーリング後の
            // 論理幅を返すため、その値から誤って倍率を1.0とみなす事態を避けられる。
            let (sx, sy) = super::desktop_screenshot_point(sx_shot, sy_shot).await;
            let button = match input.button.unwrap_or(ClickButton::Left) {
                ClickButton::Left => "left",
                ClickButton::Right => "right",
                ClickButton::Middle => "middle",
            }
            .to_owned();
            let count = input.count.unwrap_or(1) as usize;
            if count == 0 {
                return ToolResult::error("click.count must be at least 1.")
                    .with_structured(serde_json::json!({ "code": "invalid_arguments" }));
            }
            // Glide the session's agent cursor to the screen point for visibility.
            // セッションのエージェントカーソルを画面上の点まで滑らかに動かし、操作位置を見えるようにする。
            let cursor_key = super::cursor_tools::resolve_cursor_key(&args);
            crate::cursor::overlay::animate_cursor_to(cursor_key.clone(), sx, sy).await;
            self.state
                .cursor_registry
                .update_position(&cursor_key, sx, sy);

            let btn = button.clone();
            let desktop_modifiers: Vec<String> = args.str_array("modifier");
            let result = tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
                // Desktop scope is explicitly foreground and vision-driven: post
                // at the global HID tap so WindowServer delivers to the window
                // actually visible at this point. PID-posting here would silently
                // turn the foreground contract back into background delivery.
                // desktop スコープは明示的に前面・画像ベースの操作なので、グローバル HID タップに送り、
                // WindowServer がその位置に実際に見えているウィンドウへ配送するようにする。
                // ここで PID 宛てに送ると、前面で操作するという約束がこっそり背面配送に戻ってしまう。
                let modifier_refs: Vec<&str> =
                    desktop_modifiers.iter().map(String::as_str).collect();
                crate::input::mouse::click_at_xy_desktop_with_modifiers(
                    sx,
                    sy,
                    count,
                    &btn,
                    &modifier_refs,
                )
            })
            .await;
            let button_label = match button.as_str() {
                "right" => "right-click",
                "middle" => "middle-click",
                _ => "click",
            };
            return match result {
                Ok(Ok(())) => ToolResult::text(format!(
                    "✅ Sent screen-absolute {button_label} at desktop-pixel \
                     ({sx_shot:.0},{sy_shot:.0}) → screen-point ({sx:.0},{sy:.0}) \
                     (desktop scope; not driver-verified)."
                ))
                .with_structured(serde_json::json!({ "path": "cgevent_hid", "verified": false, "effect": "unverifiable" })),
                Ok(Err(e)) => ToolResult::error(format!("desktop-scope click failed: {e}")),
                Err(e) => ToolResult::error(format!("task error: {e}")),
            };
        }

        let pid = match args.require_i32("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        // Resolve this action's cursor key so its click-pulse / glide land on
        // the calling session's cursor, not the shared "default" one.
        // この操作のカーソルキーを解決し、クリック時の点滅や移動が、共有の default では
        // なく呼び出し元のセッションのカーソルに表示されるようにする。
        let cursor_key = super::cursor_tools::resolve_cursor_key(&args);

        // Surface 6: resolve element_token / element_index precedence
        // BEFORE the pixel-path fallback. Token wins on disagreement; a
        // stale token returns an explicit error instead of silently
        // falling back to the integer (Surface 6 hard constraint).
        // Surface 6 ではピクセル経由の代替処理に入る前に、element_token と element_index の優先順位を解決する。
        // 両者が食い違えばトークンを優先する。
        // トークンが古ければ整数の添字を黙って使わず、明示的なエラーを返す。
        // これは Surface 6 の必須要件。
        let element_token_arg = args.opt_str("element_token");
        let window_id_arg = args.opt_u64("window_id").map(|v| v as u32);
        let element_index_arg = args.opt_u64("element_index").map(|v| v as usize);
        let resolved = match cua_driver_core::element_token::resolve_element_args(
            pid,
            element_index_arg,
            element_token_arg.as_deref(),
            args.opt_str("snapshot_id").as_deref(),
            window_id_arg,
            "click",
        ) {
            Ok(r) => r,
            Err(e) => return e,
        };
        let element_cache = crate::ax::cache::BoundElementCache::from_resolved(&resolved);
        let (element_index, window_id, _via_token) = match resolved {
            cua_driver_core::element_token::ResolvedElement::None => (None, window_id_arg, false),
            cua_driver_core::element_token::ResolvedElement::Element {
                window_id: wid,
                element_index: idx,
                via_token,
                ..
            } => (Some(idx), wid, via_token),
        };
        let x = args
            .opt_f64("x")
            .or_else(|| args.opt_i64("x").map(|i| i as f64));
        let y = args
            .opt_f64("y")
            .or_else(|| args.opt_i64("y").map(|i| i as f64));
        let action = args.str_or("action", "press");
        // Surface 5: optional `button` arg, default "left" preserves legacy behaviour.
        // Pixel path: routes to left/right/middle CGEvent primitives.
        // AX path: "right" delegates to AXShowMenu (same surface as right_click);
        // "middle" has no AX equivalent and falls back to a pixel middle-click
        // at the element's screen-space center.
        // Surface 5 の button は任意で、既定の left が従来の動作を保つ。
        // ピクセル指定なら CGEvent の左・右・中央クリックに振り分ける。
        // AX 指定で right を選ぶと right_click と同じ AXShowMenu を使う。
        // middle に対応する AX 操作はないため、画面座標で求めた要素の中心をピクセル指定で中央クリックする。
        let button_str = args.str_or("button", "left").to_lowercase();
        // delivery_mode: per-call ladder rung. Foreground briefly activates the
        // target for both AX and pixel paths, then restores the prior app.
        // delivery_mode は呼び出し単位で選ぶ配送方法。
        // foreground なら AX とピクセルのどちらの経路でも対象を
        // 一時的にアクティブにし、操作後は元のアプリに戻す。
        let delivery_mode = super::DeliveryMode::parse(args.opt_str("delivery_mode").as_deref());
        // Reject unknown buttons explicitly so silent left-click fall-through can't
        // mask a typo. Keep "" → default left for old clients that never sent the field.
        // 誤記が左クリックとして見過ごされないよう、未知のボタン指定は明示的に拒否する。
        // このフィールドを送っていなかった旧クライアント向けに、空文字列なら既定の左ボタンを使う。
        if !matches!(button_str.as_str(), "" | "left" | "right" | "middle") {
            return ToolResult::error(format!(
                "click: unknown button \"{button_str}\" — expected one of left, right, middle."
            ));
        }
        let button_str = if button_str.is_empty() {
            "left".to_string()
        } else {
            button_str
        };
        let count = args.u64_or("count", 1) as usize;
        let from_zoom = args.bool_or("from_zoom", false);
        let debug_image_out = args.opt_str("debug_image_out");
        let modifiers: Vec<String> = args.str_array("modifier");

        // PID-routed key transitions can look correct for one AX poll and then
        // collapse to a plain click once AppKit resolves the gesture. Refuse
        // that false-success path. The explicit foreground rung uses physical
        // HID modifier transitions under an exact-window activation guard.
        // PID 宛てに送ったキーの状態変化は、一度の AX 確認では正しく見えても、AppKit がジェスチャーを
        // 解釈した時点で普通のクリックに崩れることがある。この「見かけだけ成功」を避けるため拒否する。
        // 明示的な foreground 指定では、対象ウィンドウを厳密に確認したうえで物理的な HID の修飾キー操作を使う。
        // 【補足】つまり macOS では cmd/shift 付きクリックは delivery_mode=foreground かつ window_id 必須。
        // 拒否結果の "escalation" は、次にどの配送方法で再試行すべきかをエージェントに伝える。
        if !modifiers.is_empty() && (!delivery_mode.is_foreground() || window_id.is_none()) {
            return ToolResult::error(
                "click modifiers require delivery_mode:\"foreground\" and window_id on macOS; \
                 background PID-routed events cannot preserve live modifier-key state",
            )
            .with_structured(serde_json::json!({
                "code": "background_unavailable",
                "effect": "refused",
                "escalation": {
                    "recommended": "foreground",
                    "reason": "macOS modifier clicks require exact-window HID delivery so the target observes live modifier state"
                }
            }));
        }

        if let (Some(idx), Some(wid)) = (element_index, window_id) {
            // ── AX element path ────────────────────────────────────────────
            // Retain the element out of the cache so it can't be freed by a
            // concurrent get_window_state on the same (pid, window_id) while
            // this click is mid-flight (use-after-free → daemon crash). The
            // guard lives to the end of this method, past the AX action below.
            // AX 要素指定の経路。要素をキャッシュから取り出す際に参照を保持（retain）する。これにより、
            // 同じ (pid, window_id) に対する並行の get_window_state が、クリック処理中に要素を解放する
            // （解放済みメモリの使用 → デーモンのクラッシュ）ことを防ぐ。このガードは下の AX 操作が終わるまで、
            // このメソッドの最後まで生存する。
            let element_guard = match element_cache.get_element_retained(pid, wid, idx) {
                Some(e) => e,
                None => {
                    return ToolResult::error(format!(
                        "Element index {idx} not found in cache for pid={pid} window_id={wid}. \
                     Call get_window_state first."
                    ))
                }
            };
            let element_ptr = element_guard.as_ptr();

            // ── Exact-target background gate (macOS background input v1) ──
            // The element branch is semantic AX delivery, except button=middle
            // which falls back to a routed pixel click at the element's center
            // and is therefore held to the stricter WindowPointer rung. Gate
            // BEFORE any cursor/dispatch work so a stale or sibling-owned
            // target refuses instead of acting on the wrong window.
            // macOS のバックグラウンド入力 v1 で、操作先が指定どおりのウィンドウかを確かめる。
            // 要素指定では通常 AX の操作を使うが、中央ボタンでは要素の中心への
            // ピクセルクリックに切り替わるため、より厳しい WindowPointer の判定を受ける。
            // 対象が古い場合や同じアプリの別ウィンドウに属する場合に、誤ったウィンドウを
            // 操作しないよう、カーソルの移動や操作の送信より先に判定する。
            let _mutation_lease = if !delivery_mode.is_foreground() {
                let gate_action = if button_str == "middle" {
                    cua_driver_core::background_input::BackgroundAction::WindowPointer
                } else {
                    cua_driver_core::background_input::BackgroundAction::AxSemantic
                };
                match super::gate_background_window_action(pid, wid, Some(element_ptr), gate_action)
                    .await
                {
                    Ok(lease) => Some(lease),
                    Err(refusal_result) => return refusal_result,
                }
            } else {
                None
            };

            // 【補足】中央ボタンは下でピクセルクリックになるため、LibreOffice ならここで拒否する。
            // 左/右ボタンは AX 操作なので拒否しないが、pixel_refusal は後の選択フォールバック可否の判定にも使う。
            let pixel_refusal = libreoffice_pixel_refusal(apps::bundle_id_for_pid(pid).as_deref());
            if button_str == "middle" {
                if let Some(refusal) = pixel_refusal {
                    return refusal;
                }
            }

            // Surface 5: button=right on the AX path → AXShowMenu (the same surface
            // the dedicated `right_click` tool dispatches). Threads through the
            // identical perform_ax_click code path with the action remapped.
            // Surface 5 の AX 経路で button が right なら、専用の right_click ツールと同じく AXShowMenu を呼ぶ。
            // 操作名を読み替えることで、同じ perform_ax_click の処理を通せる。
            let effective_action = if button_str == "right" && action == "press" {
                "show_menu".to_string()
            } else {
                action.clone()
            };

            // Animate cursor to element center BEFORE firing AX action,
            // mirroring Swift's `performElementClick` → `animateAndWait(to:)`.
            // AX の操作を実行する前に、カーソルを要素の中心まで滑らかに移動する。
            // Swift 版が performElementClick から animateAndWait(to:) を呼ぶ順序に合わせる。
            let center_ptr = element_ptr;
            let center = tokio::task::spawn_blocking(move || unsafe {
                crate::ax::bindings::element_screen_center(center_ptr as AXUIElementRef)
            })
            .await
            .ok()
            .flatten();

            // Surface 5: button=middle on the AX path has no AX equivalent.
            // Fall back to a pixel middle-click at the element's screen-space center
            // so the request still produces a real middle-button event (browser tab
            // close, autoscroll, etc.). If we can't resolve a center, error rather
            // than silently degrade to AXPress.
            // Surface 5 の AX 経路には中央ボタンに相当する操作がないため、
            // 要素の画面上の中心をピクセル指定で中央クリックする。
            // ブラウザーのタブを閉じる、自動スクロールを始めるなどの実際の中央ボタン操作になる。
            // 中心を求められないときは、黙って AXPress に切り替えずエラーにする。
            if button_str == "middle" {
                let (cx, cy) = match center {
                    Some(c) => c,
                    None => {
                        return ToolResult::error(
                            "click(button=middle) on element_index: could not resolve element \
                         center for the pixel-middle-click fallback. Pass x, y directly.",
                        )
                    }
                };
                crate::cursor::overlay::send_command(
                    cursor_key.clone(),
                    cursor_overlay::OverlayCommand::PinAbove(wid as u64),
                );
                crate::cursor::overlay::animate_cursor_to(cursor_key.clone(), cx, cy).await;
                self.state
                    .cursor_registry
                    .update_position(&cursor_key, cx, cy);

                let mods_owned = modifiers.clone();
                let foreground = delivery_mode.is_foreground();
                let result = tokio::task::spawn_blocking(move || {
                    let m: Vec<&str> = mods_owned.iter().map(String::as_str).collect();
                    if foreground && !m.is_empty() {
                        crate::input::skylight::with_foreground_hid_activation(
                            pid as libc::pid_t,
                            wid,
                            || {
                                crate::input::mouse::click_at_xy_desktop_with_modifiers_preserving_cursor(
                                    cx, cy, 1, "middle", &m,
                                )
                            },
                        )
                    } else {
                        crate::input::mouse::middle_click_at_xy(pid, cx, cy, &m)
                    }
                })
                .await;
                return match result {
                    Ok(Ok(())) => ToolResult::text(format!(
                        "✅ Posted middle-click to pid {pid} at element [{idx}] center \
                         (background CGEvent; not driver-verified — confirm via screenshot)."
                    ))
                    .with_structured(serde_json::json!({ "path": "cgevent", "verified": false, "effect": "unverifiable" })),
                    Ok(Err(e)) => ToolResult::error(format!("Middle-click failed: {e}")),
                    Err(e)     => ToolResult::error(format!("Task error: {e}")),
                };
            }

            if let Some((cx, cy)) = center {
                // Pin overlay above target window first.
                // まず対象ウィンドウの上にオーバーレイを固定する。
                crate::cursor::overlay::send_command(
                    cursor_key.clone(),
                    cursor_overlay::OverlayCommand::PinAbove(wid as u64),
                );
                crate::cursor::overlay::animate_cursor_to(cursor_key.clone(), cx, cy).await;
                // Keep the registry in sync with the overlay so
                // get_agent_cursor_state reports a truthful position even when
                // the click was dispatched via the AX path (no pixel coords).
                // オーバーレイとレジストリを同期する。
                // ピクセル座標のない AX 経由のクリックでも、get_agent_cursor_state が実際の位置を返せるようにするため。
                self.state
                    .cursor_registry
                    .update_position(&cursor_key, cx, cy);
            }

            // Resolve a pointer alternative before dispatch for elements with
            // no click-like action and collection items with AX selection.
            // クリックに相当する操作を提供しない要素や、AX で選択できるコレクション
            // 項目について、操作を送る前にポインターによる代替手段を求めておく。
            let selection_candidate = if matches!(effective_action.as_str(), "press" | "click") {
                tokio::task::spawn_blocking(move || unsafe {
                    preferred_click_action(&copy_action_names(element_ptr as AXUIElementRef))
                        .is_none()
                        || crate::input::ax_actions::nearest_container_selection_state(element_ptr)
                            .is_some()
                })
                .await
                .unwrap_or(false)
            } else {
                false
            };
            let mut selection_pixel = if selection_candidate && pixel_refusal.is_none() {
                if let Some((cx, cy)) = center {
                    super::px_frame::resolve_or_refuse(wid)
                        .await
                        .ok()
                        .and_then(|frame| {
                            let window_x = cx - frame.bounds.x;
                            let window_y = cy - frame.bounds.y;
                            (window_x.is_finite()
                                && window_y.is_finite()
                                && window_x >= 0.0
                                && window_y >= 0.0
                                && window_x <= frame.bounds.width
                                && window_y <= frame.bounds.height)
                                .then_some(SelectionPixelTarget {
                                    screen_x: cx,
                                    screen_y: cy,
                                    window_x,
                                    window_y,
                                })
                        })
                } else {
                    None
                }
            } else {
                None
            };
            // The selection fallback delivers a routed window-local pixel
            // click — a stricter (WindowPointer) rung than the semantic gate
            // above. In background, drop the fallback rather than silently
            // escalate when the pointer rung would refuse (e.g. a
            // minimized/hidden target); the semantic path still runs.
            // 選択操作の代替処理は、ウィンドウ内のピクセルを指定してクリックするので、
            // 上で行った AX 操作の判定より厳しい WindowPointer の条件が適用される。
            // 対象が最小化または非表示でポインター操作が許可されない場合など、
            // バックグラウンドではその条件を黙って越えず、代替処理を省く。
            // AX 操作は引き続き実行する。
            if selection_pixel.is_some()
                && !delivery_mode.is_foreground()
                && _mutation_lease
                    .as_ref()
                    .expect("background element actions hold the per-pid lease")
                    .gate_again(
                        wid,
                        Some(element_ptr),
                        cua_driver_core::background_input::BackgroundAction::WindowPointer,
                    )
                    .await
                    .is_err()
            {
                selection_pixel = None;
            }

            // ── Focus-suppression wrap (Swift WindowChangeDetector + FocusGuard) ──
            // Capture prior frontmost, arm the wildcard suppressor in the
            // snapshot, then arm a targeted suppressor across the AX action
            // itself via FocusGuard. After the action returns, detect any
            // new-window / foreground side-effects and append a one-liner
            // suffix matching Swift's wording.
            // フォーカス抑制の囲み処理（Swift の WindowChangeDetector + FocusGuard に相当）。
            // 操作前の最前面アプリを記録し、スナップショット時に全体向け（ワイルドカード）の抑制を有効化し、
            // さらに AX 操作の間は FocusGuard で対象を絞った抑制を有効にする。操作後は新しいウィンドウの出現や
            // 前面化といった副作用を検出し、Swift と同じ文言の 1 行を結果の末尾に付け足す。
            let prior_front = apps::frontmost_pid();
            let foreground = delivery_mode.is_foreground();
            let snapshot = if foreground {
                WindowChangeDetector::snapshot_without_suppression(prior_front)
            } else {
                WindowChangeDetector::snapshot(prior_front)
            };

            // Run AX work on a blocking thread (can't block async executor).
            // Use `effective_action` so button=right rewrites press → show_menu.
            // 非同期の実行器を占有しないよう、AX の処理をブロッキング用スレッドで行う。
            // effective_action を使い、button が right なら press を show_menu に読み替える。
            let action_clone = effective_action.clone();
            // Thread the resolved session cursor key into the blocking AX path
            // so its ShowFocusRect + ClickPulse land on THIS session's cursor,
            // not the shared "default" one (which would light the wrong cursor
            // and stomp default for a non-default session).
            // 解決したセッションのカーソルキーをブロッキング側の AX 処理にも渡す。
            // ShowFocusRect と ClickPulse がこのセッションのカーソルに表示されるようにし、既定で
            // ないセッションが共有の default のカーソルを誤って光らせたり状態を上書きしたりしないようにする。
            let ck = cursor_key.clone();
            let selection_modifiers = modifiers.clone();
            // 【補足】perform_ax_click() の戻り値は (メッセージ, WebKit 待機が必要か, 空振りの疑いがあるか,
            // 効果を読み戻しで確認できたか, ピクセル選択で実行したか) のタプル。foreground 時はこれに
            // 「実際に前面化できたか（fronted）」を加えた組を返す。
            // foreground では修飾キーの有無で前面化の方式を変える:
            //   - 修飾キーあり → with_foreground_hid_activation（物理 HID の修飾キー状態を相手に見せるため）
            //   - 修飾キーなし → with_foreground_assist（一時的に前面化して操作後に元へ戻す。前面化できたかを返す）
            // 操作後 150ms 待つのは、元のアプリへ戻す前に一時的な UI（メニュー等）が落ち着くのを待つため【推測】。
            let result = focus_guard::with_focus_suppressed(
                if foreground { None } else { Some(pid) },
                prior_front,
                "click.AXPress",
                || async move {
                    tokio::task::spawn_blocking(move || {
                        if foreground {
                            let mut outcome = None;
                            let has_modifiers = !selection_modifiers.is_empty();
                            let action = || {
                                outcome = Some(perform_ax_click(
                                    element_ptr,
                                    idx,
                                    pid,
                                    wid,
                                    &action_clone,
                                    &ck,
                                    selection_pixel,
                                    &selection_modifiers,
                                    foreground,
                                )?);
                                std::thread::sleep(std::time::Duration::from_millis(150));
                                Ok(())
                            };
                            let fronted = if has_modifiers {
                                crate::input::skylight::with_foreground_hid_activation(
                                    pid as libc::pid_t,
                                    wid,
                                    action,
                                )?;
                                true
                            } else {
                                crate::input::skylight::with_foreground_assist(
                                    pid as libc::pid_t,
                                    wid,
                                    action,
                                )?
                            };
                            let outcome = outcome.ok_or_else(|| {
                                anyhow::anyhow!("foreground AX click did not execute")
                            })?;
                            Ok((outcome, fronted))
                        } else {
                            perform_ax_click(
                                element_ptr,
                                idx,
                                pid,
                                wid,
                                &action_clone,
                                &ck,
                                selection_pixel,
                                &selection_modifiers,
                                false,
                            )
                            .map(|outcome| (outcome, false))
                        }
                    })
                    .await
                },
            )
            .await;

            // Drop the wildcard lease + detect window/foreground side-effects.
            // ワイルドカードのリースを終了し、ウィンドウや前面アプリに生じた変化を検出する。
            let changes = super::finish_window_observation(snapshot, &args).await;

            match result {
                Ok(Ok((
                    (
                        mut msg,
                        needs_webkit_delay,
                        suspected_noop,
                        interaction_verified,
                        selection_via_pixel,
                    ),
                    fronted,
                ))) => {
                    // For text inputs, wait 800ms for WebKit DOM focus to settle
                    // before returning — matches the Swift reference behaviour.
                    // テキスト入力欄では、WebKit の DOM のフォーカスが落ち着くよう800ミリ秒待ってから戻る。
                    // Swift の参照実装に合わせる。
                    if needs_webkit_delay {
                        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
                    }
                    msg.push_str(&changes.result_suffix());
                    // Dispatch alone is not verification. Only explicit selection
                    // or editable-combo focus read-back confirms the effect.
                    // 操作を送っただけでは効果を確認できない。
                    // 選択状態、または編集可能なコンボボックスのフォーカスを明示的に読み戻したときだけ効果を確認できる。
                    let mut structured = serde_json::json!({
                        "path": if selection_via_pixel {
                            if fronted { "cgevent_fg" } else { "cgevent" }
                        } else if fronted {
                            "ax_fg"
                        } else {
                            "ax"
                        },
                        "verified": interaction_verified,
                        "effect": if interaction_verified {
                            "confirmed"
                        } else if suspected_noop {
                            "suspected_noop"
                        } else {
                            "unverifiable"
                        },
                    });
                    if interaction_verified {
                        structured["evidence"] = serde_json::json!([
                            { "kind": "accessibility_readback" }
                        ]);
                    }
                    if suspected_noop {
                        structured["escalation"] = serde_json::json!({
                            "recommended": "px",
                            "reason": "element does not advertise this action — the \
                                       AX press likely no-op'd. Do an element px \
                                       action: click by pixel (x,y) off the \
                                       screenshot from get_window_state."
                        });
                    }
                    ToolResult::text(msg).with_structured(structured)
                }
                Ok(Err(e)) if e.is::<UnconfirmedAxAction>() => {
                    unconfirmed_ax_result(e.downcast_ref().unwrap(), Some(idx), foreground)
                }
                Ok(Err(e)) => ToolResult::error(format!("AX action failed: {e}")),
                Err(e) => ToolResult::error(format!("Task error: {e}")),
            }
        } else if let (Some(mut cx), Some(mut cy)) = (x, y) {
            // ── Pixel path ─────────────────────────────────────────────────
            // ピクセル座標を指定する経路。

            // debug_image_out: capture fresh screenshot, overlay crosshair BEFORE
            // any coordinate translation (so it shows received coords in the same
            // space the caller was reasoning in).
            // debug_image_out では新しいスクリーンショットを取得し、座標変換より前に十字マークを重ねる。
            // 受け取った座標を、呼び出し元が位置を判断したのと同じ画像上に示すため。
            if let Some(ref dbg_path) = debug_image_out {
                if from_zoom {
                    return ToolResult::error(
                        "debug_image_out is incompatible with from_zoom — \
                         received (x, y) would be in zoom-crop space, not window-local.",
                    );
                }
                match window_id {
                    None => return ToolResult::error("debug_image_out requires window_id."),
                    Some(wid) => {
                        // Session-effective max dimension so debug_image_out
                        // matches the resize the calling session sees in
                        // get_window_state (precedence: session override > global).
                        // debug_image_out を呼び出し元のセッションが get_window_state で
                        // 見る画像と同じ縮尺にするため、そのセッションの実効最大寸法を使う。
                        // セッションの指定を全体の設定より優先する。
                        let max_dim = self.state.session_config.effective_max_image_dimension(
                            args.opt_str("_session_id").as_deref(),
                            &self.state.config.read().unwrap(),
                        );
                        let dbg_path_c = dbg_path.clone();
                        let dbg_result = tokio::task::spawn_blocking(move || {
                            let png = crate::capture::screenshot_window_bytes(wid)?;
                            let png = crate::capture::resize_png_if_needed(&png, max_dim)?;
                            crate::capture::write_crosshair_png(&png, cx, cy, &dbg_path_c)
                        })
                        .await;
                        match dbg_result {
                            Err(e) => {
                                return ToolResult::error(format!(
                                    "debug_image_out task failed: {e}. Not dispatching click."
                                ))
                            }
                            Ok(Err(e)) => {
                                return ToolResult::error(format!(
                                    "debug_image_out write failed: {e}. Not dispatching click."
                                ))
                            }
                            Ok(Ok(())) => {}
                        }
                    }
                }
            }

            if from_zoom {
                match self.state.zoom_registry.get(pid) {
                    Some(ctx) => {
                        let (wx, wy) = ctx.zoom_to_window(cx, cy);
                        cx = wx;
                        cy = wy;
                    }
                    None => {
                        return ToolResult::error(format!(
                            "from_zoom=true but no zoom context for pid {pid}. Call zoom first."
                        ))
                    }
                }
            } else if let Some(ratio) = self.state.resize_registry.ratio(pid, window_id) {
                // Coordinates are in the downscaled image space; scale back to native pixels.
                // 座標は縮小後の画像を基準にしているので、元のピクセル座標に戻す。
                cx *= ratio;
                cy *= ratio;
            }

            // ── Window-local → screen coordinate translation ──────────────────
            // `click_at_xy` accepts screen-space coordinates (top-left origin).
            // Callers supply window-local screenshot pixels; `px_frame` adds the
            // window's screen-origin (and divides out the Retina backing scale)
            // to produce the final screen position, or refuses when the window
            // has no live frame — see px_frame's module docs for why there is
            // no screen-absolute fallback.
            //
            // win_local_x/y: window-local logical-pixel coords needed for
            // CGEventSetWindowLocation in the Chromium recipe.
            // ウィンドウ内の座標を画面座標へ変換する。
            // click_at_xy は左上を原点とする画面座標を受け付ける。
            // 呼び出し元が指定するのはウィンドウのスクリーンショット内のピクセル座標なので、
            // px_frame が Retina の倍率を除き、画面上のウィンドウ原点を加えて最終位置を求める。
            // ウィンドウの現在のフレームがなければ拒否する。
            // 画面の絶対座標で代用しない理由は px_frame のモジュール文書を参照。
            let (screen_x, screen_y, win_local_x, win_local_y) = if let Some(wid) = window_id {
                match super::px_frame::resolve_or_refuse(wid).await {
                    Ok(frame) => {
                        let (sx, sy, lx, ly) = frame.to_screen(cx, cy);
                        // A window-local point outside the live frame would
                        // dispatch onto whatever occupies that screen point —
                        // the same wrong-surface misclick class as #2237.
                        // Refuse in background, where the caller cannot see
                        // what is actually under the translated point.
                        // ウィンドウ内として指定した点が現在のフレーム外にあれば、
                        // その画面座標を占める別のものをクリックしてしまう。
                        // #2237 と同じ種類の誤操作。
                        // バックグラウンドでは呼び出し元から変換後の点の下に何があるか見えないため、この操作を拒否する。
                        if !delivery_mode.is_foreground()
                            && (lx < 0.0
                                || ly < 0.0
                                || lx > frame.bounds.width
                                || ly > frame.bounds.height)
                        {
                            return ToolResult::error(format!(
                                "click: window-local point ({lx:.1}, {ly:.1}) pt lies outside \
                                 window {wid}'s {:.0}×{:.0} pt frame; background delivery \
                                 refused. Re-read coordinates from a fresh get_window_state \
                                 screenshot.",
                                frame.bounds.width, frame.bounds.height
                            ));
                        }
                        (sx, sy, lx, ly)
                    }
                    Err(refusal) => return refusal,
                }
            } else {
                // No window_id → treat x,y as screen coordinates (legacy behaviour).
                // window_id がなければ、従来どおり x と y を画面座標として扱う。
                (cx, cy, cx, cy)
            };

            // ── Exact-target background gate (macOS background input v1) ──
            // A window-addressed background pixel action targets coordinates,
            // which only mean something while the exact window is current and
            // not minimized/hidden: a stale target would let the pid-scoped
            // hit-test or routed events land on a same-process sibling. Gate
            // BEFORE the AX hit-test backend and any cursor/dispatch work.
            // delivery_mode:"foreground" stays the explicit last resort.
            // macOS のバックグラウンド入力 v1 による「対象ウィンドウの厳密確認」。ウィンドウを指定した
            // 背面のピクセル操作は座標を対象にしており、その座標は対象ウィンドウが現在のもので、かつ
            // 最小化・非表示でないときにしか意味を持たない。古い対象のままだと、PID 単位のヒットテストや
            // 送ったイベントが同じプロセスの別ウィンドウに当たってしまう。そのため AX ヒットテストや
            // カーソル移動・送信より前に判定する。delivery_mode:"foreground" は引き続き明示的な最後の手段。
            // 【補足】held_by_current_task: invoke_app_click 等の呼び出し元が既に同じ PID の利用権（リース）を
            // 持っている場合は二重取得（自分自身との待ち合わせ＝デッドロック）を避けるため判定を省く。
            let mutation_lease_held = crate::background_mutation::held_by_current_task(pid);
            let _mutation_lease = if !delivery_mode.is_foreground() && !mutation_lease_held {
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

            // A background PX action can still use an accessibility delivery
            // backend after resolving the requested screen point. This keeps
            // targeting (PX) orthogonal to delivery (AX) and avoids making a
            // Chromium/AppKit window key merely to satisfy first-mouse rules.
            // 背面のピクセル（PX）操作でも、指定した画面上の点を解決した後は、アクセシビリティ（AX）による
            // 配送手段を使える。こうして「どこを狙うか（PX）」と「どう届けるか（AX）」を独立させ、
            // first-mouse の規則（非アクティブウィンドウへの最初のクリックはアクティブ化に使われる）を満たすためだけに
            // Chromium/AppKit のウィンドウをキーウィンドウにすることを避ける。
            // 【補足】条件は「背面・ウィンドウ指定・左ボタン・1 回・修飾キーなし」。その座標にある AX 要素へ
            // AXPress（action="focus" ならフォーカス設定）を行い、成功すればマウスイベントは送らずに終える。
            // 要素が見つからない・別ウィンドウのもの等で Ok(None) のときは、下の通常のピクセル経路に進む。
            if !delivery_mode.is_foreground()
                && window_id.is_some()
                && button_str == "left"
                && count == 1
                && modifiers.is_empty()
            {
                let focus_only = action == "focus";
                let hit_test_wid = window_id.expect("guarded by window_id.is_some() above");
                let ax_result = tokio::task::spawn_blocking(move || unsafe {
                    let Some(element) = element_at_screen_position(pid, screen_x, screen_y) else {
                        return Ok::<Option<i32>, anyhow::Error>(None);
                    };
                    // The pid-scoped hit-test can resolve an element from a
                    // same-process sibling overlapping the requested point.
                    // Require proven ancestry in the requested window before
                    // acting; otherwise fall through to the routed pixel path
                    // (already gated for this exact window).
                    // PID によるヒットテストでは、指定した点に重なっている
                    // 同一プロセスの別ウィンドウの要素が見つかることがある。
                    // 操作前に AX 要素の親をたどって指定ウィンドウに属することを確認する。
                    // 確認できなければ、当該ウィンドウへの操作が可能とすでに確認したピクセル経路に進む。
                    if crate::ax::exact_target::element_window_id(element) != Some(hit_test_wid) {
                        CFRelease(element as _);
                        return Ok(None);
                    }
                    if !focus_only
                        && !copy_action_names(element)
                            .iter()
                            .any(|action| action == "AXPress")
                        && libreoffice_pixel_refusal(apps::bundle_id_for_pid(pid).as_deref())
                            .is_some()
                    {
                        CFRelease(element as _);
                        return Ok(None);
                    }
                    let status = if focus_only {
                        crate::input::ax_actions::focus_element(element as usize)
                            .map(|()| kAXErrorSuccess)
                    } else {
                        let press = core_foundation::string::CFString::new("AXPress");
                        Ok(AXUIElementPerformAction(
                            element,
                            press.as_concrete_TypeRef(),
                        ))
                    };
                    CFRelease(element as _);
                    status.map(Some)
                })
                .await;
                match ax_result {
                    Ok(Ok(Some(kAXErrorSuccess))) => {
                        crate::cursor::overlay::send_command(
                            cursor_key.clone(),
                            cursor_overlay::OverlayCommand::PinAbove(hit_test_wid as u64),
                        );
                        crate::cursor::overlay::animate_cursor_to(
                            cursor_key.clone(),
                            screen_x,
                            screen_y,
                        )
                        .await;
                        self.state
                            .cursor_registry
                            .update_position(&cursor_key, screen_x, screen_y);
                        if !focus_only {
                            crate::cursor::overlay::send_command(
                                cursor_key.clone(),
                                cursor_overlay::OverlayCommand::ClickPulse {
                                    x: screen_x,
                                    y: screen_y,
                                },
                            );
                        }
                        let label = if focus_only { "focused" } else { "pressed" };
                        return ToolResult::text(format!(
                            "✅ PX hit-test {label} the background element via AX."
                        ))
                        .with_structured(serde_json::json!({
                            "path": "ax",
                            "verified": false,
                            "effect": "unverifiable"
                        }));
                    }
                    Ok(Ok(Some(status))) if !focus_only => {
                        return super::ax_action_unconfirmed("AXPress", None, status);
                    }
                    Ok(Ok(None)) if focus_only => {
                        return ToolResult::error(
                            "Background PX focus is unavailable at the requested point.".to_owned(),
                        )
                        .with_structured(serde_json::json!({
                            "code": "background_unavailable"
                        }));
                    }
                    Ok(Err(error)) if focus_only => {
                        return ToolResult::error(format!("Background PX focus failed: {error}"))
                            .with_structured(serde_json::json!({
                                "code": "background_unavailable"
                            }));
                    }
                    Err(error) => {
                        return ToolResult::computer_use_error(
                            "operation_failed",
                            format!("Background PX accessibility task failed: {error}"),
                            true,
                        );
                    }
                    _ => {}
                }
            }

            // Resolve the effective delivery posture before observation. A
            // requested foreground click without a window id still degrades to
            // background, matching the existing contract and result label.
            // 状態を観測する前に、実際に使う配送方法を決める。
            // 前面クリックを要求されてもウィンドウ ID がなければ、
            // 既存の仕様と結果の表記どおりバックグラウンド扱いになる。
            let fg = delivery_mode.is_foreground() && window_id.is_some();
            if let Some(refusal) =
                libreoffice_pixel_refusal(apps::bundle_id_for_pid(pid).as_deref())
            {
                return refusal;
            }
            let activation_policy = pixel_activation_policy(&button_str, fg, window_id.is_some());

            // Pin the overlay above the target window BEFORE animating so
            // the cursor is already sandwiched correctly while it glides in.
            // 移動アニメーションより先に対象ウィンドウの上へオーバーレイを
            // 固定し、カーソルが近づいている間も正しい重なり順を保つ。
            if let Some(wid) = window_id {
                crate::cursor::overlay::send_command(
                    cursor_key.clone(),
                    cursor_overlay::OverlayCommand::PinAbove(wid as u64),
                );
            }
            // Animate the visual cursor to the click point and wait for it to
            // arrive — mirrors Swift's `AgentCursor.shared.animateAndWait(to:)`.
            // 表示用カーソルをクリック位置まで滑らかに移動し、到着するまで待つ。
            // Swift の AgentCursor.shared.animateAndWait(to:) に合わせる。
            crate::cursor::overlay::animate_cursor_to(cursor_key.clone(), screen_x, screen_y).await;
            // Keep the registry in sync with the overlay (see AX path above).
            // 上の AX 経路と同様に、レジストリをオーバーレイと同期する。
            self.state
                .cursor_registry
                .update_position(&cursor_key, screen_x, screen_y);

            // ── Focus-suppression wrap (Swift WindowChangeDetector + FocusGuard) ──
            // A pixel click can land on a "Sign In" button that opens a sheet
            // or a Safari link that activates a new tab — same side-effect
            // shape as the AX path, so we wrap identically.
            // ピクセルクリックでも、シートを開く「Sign In」ボタンや、新しいタブを開く Safari のリンクに
            // 当たることがある。AX 経路と同じ種類の副作用なので、同じように囲む。
            // 【補足】activation_policy ごとにスナップショットの抑制方法を変える: SuppressTarget は全面抑制、
            // AllowTargetWithoutRaise は対象 pid のアクティブ化だけ許可、ForegroundAssist は抑制しない。
            let prior_front = apps::frontmost_pid();
            let snapshot = match activation_policy {
                PixelActivationPolicy::SuppressTarget => {
                    WindowChangeDetector::snapshot(prior_front)
                }
                PixelActivationPolicy::AllowTargetWithoutRaise => {
                    WindowChangeDetector::snapshot_allowing_activation(prior_front, pid)
                }
                PixelActivationPolicy::ForegroundAssist => {
                    WindowChangeDetector::snapshot_without_suppression(prior_front)
                }
            };

            // Restore the Swift background-click prologue that was left
            // disconnected in the original Rust port. It makes an opaque
            // target AppKit-active without raising/restacking its window, which
            // is required by Chromium gates and remote-HID proxies such as
            // iPhone Mirroring. Re-pin after the focus record because changing
            // AppKit active state can disturb overlay ordering.
            // 元の Rust 移植で切り離されたままだった、Swift 版の背面クリックの前処理を復活させる。これは
            // ウィンドウを前面に上げたり重なり順を変えたりせずに、対象を AppKit 上アクティブにするもので、
            // Chromium の判定や iPhone ミラーリングのようなリモート HID プロキシで必要になる。
            // AppKit のアクティブ状態を変えるとオーバーレイの重なり順が乱れることがあるため、
            // フォーカス記録の後でオーバーレイを再固定（PinAbove）する。
            let focus_without_raise =
                if activation_policy == PixelActivationPolicy::AllowTargetWithoutRaise {
                    let wid = window_id.expect("activation policy requires window_id");
                    match tokio::task::spawn_blocking(move || {
                        crate::input::mouse::prepare_background_pixel_click(pid, wid)
                    })
                    .await
                    {
                        Ok(activated) => {
                            crate::cursor::overlay::send_command(
                                cursor_key.clone(),
                                cursor_overlay::OverlayCommand::PinAbove(wid as u64),
                            );
                            activated
                        }
                        Err(error) => {
                            return ToolResult::error(format!(
                                "Background click activation task failed: {error}"
                            ));
                        }
                    }
                } else {
                    false
                };

            // Pulse only after the activation settle so it visually coincides
            // with the real target click rather than the private focus prelude.
            // 実際の対象へのクリックと同時に光って見えるよう、アクティブ化が落ち着くのを待ってから点滅させる。
            crate::cursor::overlay::send_command(
                cursor_key.clone(),
                cursor_overlay::OverlayCommand::ClickPulse {
                    x: screen_x,
                    y: screen_y,
                },
            );

            let mods_owned = modifiers.clone();
            // Surface 5: route to the right/middle CGEvent primitives when
            // button != left. Left-button path stays on the existing Chromium-
            // routed `click_at_xy_with_window_local` for back-compat.
            // Surface 5: button が left 以外なら、右/中央ボタン用の CGEvent プリミティブに振り分ける。
            // 左ボタンは後方互換のため、既存の Chromium 向け click_at_xy_with_window_local 経路のまま。
            // 【補足】focus_guard への第 1 引数は「前面化を抑えたい pid」。SuppressTarget のときだけ対象を抑え、
            // それ以外（対象のアクティブ化を許す/明示的に前面化する）では None を渡す。
            let button_kind = button_str.clone();
            let result = focus_guard::with_focus_suppressed(
                if activation_policy == PixelActivationPolicy::SuppressTarget {
                    Some(pid)
                } else {
                    None
                },
                prior_front,
                "click.pixel",
                || async move {
                    tokio::task::spawn_blocking(move || {
                        let has_modifiers = !mods_owned.is_empty();
                        let do_click = move || -> anyhow::Result<()> {
                            let m: Vec<&str> = mods_owned.iter().map(String::as_str).collect();
                            if fg && !m.is_empty() {
                                return crate::input::mouse::click_at_xy_desktop_with_modifiers_preserving_cursor(
                                    screen_x,
                                    screen_y,
                                    count,
                                    &button_kind,
                                    &m,
                                );
                            }
                            match button_kind.as_str() {
                                "right" => {
                                    if let Some(wid) = window_id {
                                        return crate::input::mouse::right_click_at_xy_with_window_local(
                                            pid, screen_x, screen_y, win_local_x, win_local_y, wid, &m,
                                        );
                                    }
                                    crate::input::mouse::right_click_at_xy(pid, screen_x, screen_y, &m)
                                }
                                "middle" => {
                                    if let Some(wid) = window_id {
                                        return crate::input::mouse::middle_click_at_xy_with_window_local(
                                            pid, screen_x, screen_y, win_local_x, win_local_y, wid, &m,
                                        );
                                    }
                                    crate::input::mouse::middle_click_at_xy(pid, screen_x, screen_y, &m)
                                }
                                // "left" (default) or anything else — preserve legacy left-click path.
                                // "left"（既定）またはそれ以外 — 従来の左クリック経路を維持する。
                                _ => {
                                    // When we know the window_id, pass the window-local coordinates so
                                    // `click_at_xy_with_window_local` can stamp `CGEventSetWindowLocation`
                                    // and Chromium-specific fields (f40, f51, f58, f91, f92) onto events
                                    // for better backgrounded-target delivery.
                                    // window_id が分かっていればウィンドウ内座標を渡す。これにより
                                    // CGEventSetWindowLocation と Chromium 固有のフィールド（f40, f51, f58, f91, f92）を
                                    // イベントに書き込み、背面の対象へ届きやすくする。
                                    if let Some(wid) = window_id {
                                        return crate::input::mouse::click_at_xy_with_window_delivery(
                                            pid, screen_x, screen_y,
                                            win_local_x, win_local_y,
                                            wid, count, &m,
                                            crate::input::mouse::WindowClickDelivery::from_foreground(fg),
                                        );
                                    }
                                    crate::input::mouse::click_at_xy(pid, screen_x, screen_y, count, &m)
                                }
                            }
                        };
                        // Foreground rung: brief front → click → restore.
                        // Returns whether the window was ACTUALLY fronted, so the
                        // reported `path` honestly reflects the rung that ran.
                        // 前面化の段階: 一時的に前面化 → クリック → 元に戻す。
                        // ウィンドウが「実際に」前面化されたかを返し、結果の `path` が実際に使った段階を正直に示すようにする。
                        match (fg, window_id, has_modifiers) {
                            (true, Some(wid), true) => {
                                crate::input::skylight::with_foreground_hid_activation(
                                    pid as libc::pid_t,
                                    wid,
                                    do_click,
                                )
                                .map(|_| true)
                            }
                            (true, Some(wid), false) => {
                                crate::input::skylight::with_foreground_assist(
                                    pid as libc::pid_t,
                                    wid,
                                    do_click,
                                )
                            }
                            _ => do_click().map(|_| false),
                        }
                    })
                    .await
                },
            )
            .await;

            // The no-raise record can make NSWorkspace report the target as
            // active even though its window never moved in z-order. Once the
            // click has been queued, restore the prior app if the target is
            // still reported frontmost. Base this on observed state, not
            // `focus_without_raise`: the private recipe can report failure
            // after partially activating the target, and the raw click can
            // self-activate even when that recipe is unavailable. Do not
            // overwrite a different app here; the wildcard suppression lease
            // handles genuine side effects.
            // 前面に上げない（no-raise）フォーカス記録により、ウィンドウの重なり順は変わっていないのに
            // NSWorkspace が対象をアクティブと報告することがある。クリックをキューに入れた後も対象が最前面と
            // 報告されていれば、元のアプリに戻す。判断は focus_without_raise ではなく観測した状態に基づく:
            // 非公開の手順は対象を一部アクティブにした後で失敗を返すことがあり、その手順が使えなくても生のクリックで
            // 対象が自らアクティブになることもあるため。ここで別のアプリを上書きしてはならない。本物の副作用は
            // ワイルドカードの抑制リースが扱う。
            // 【補足】50ms 待つのは、クリックによるアクティブ化が NSWorkspace に反映されるのを待つため。
            if activation_policy == PixelActivationPolicy::AllowTargetWithoutRaise
                && prior_front != Some(pid)
            {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                if let Some(previous_pid) = background_pixel_restore_pid(
                    activation_policy,
                    prior_front,
                    pid,
                    apps::frontmost_pid(),
                ) {
                    let _ = apps::activate_pid(previous_pid);
                }
            }

            let changes = super::finish_window_observation(snapshot, &args).await;

            let button_label = match button_str.as_str() {
                "right" => "right-click",
                "middle" => "middle-click",
                _ => "click",
            };
            match result {
                Ok(Ok(fronted)) => {
                    // `with_foreground_assist` returns `false` when the fronting SPIs
                    // were unavailable and it clicked WITHOUT activation — report the
                    // background path in that case so `path` reflects the rung that ran.
                    // 前面化用の SPI（非公開 API）が使えず、アクティブ化せずにクリックした場合、
                    // with_foreground_assist は false を返す。その場合は背面経路として報告し、
                    // `path` が実際に使った段階を示すようにする。
                    let (path, mode_label) = if fg && fronted {
                        ("cgevent_fg", "foreground CGEvent")
                    } else {
                        ("cgevent", "background CGEvent")
                    };
                    ToolResult::text(format!(
                        "✅ Posted {button_label} to pid {pid} ({mode_label}; \
                         not driver-verified — confirm via screenshot).{}",
                        changes.result_suffix()
                    ))
                    .with_structured(serde_json::json!({
                        "path": path,
                        "verified": false,
                        "effect": "unverifiable",
                        "focus_without_raise": focus_without_raise
                    }))
                }
                Ok(Err(e)) => ToolResult::error(format!("{button_label} failed: {e}")),
                Err(e) => ToolResult::error(format!("Task error: {e}")),
            }
        } else {
            ToolResult::error(
                "Provide either (element_index + window_id) or (x + y). pid is always required.",
            )
        }
    }
}

// 【補足】app_context クリックで AX 操作（AXPick/AXPress）を使えるか判定する。
// 「左ボタン・1 回・修飾キーなし」の素朴なクリックだけが AX 操作に置き換え可能で、
// それ以外（右クリック、ダブルクリック、修飾キー付き）はポインター操作が必要なので None を返す。
fn app_semantic_action(
    actions: &[String],
    button: &str,
    count: usize,
    modified: bool,
) -> Option<&'static str> {
    if button == "left" && count == 1 && !modified {
        preferred_click_action(actions)
    } else {
        None
    }
}

// 【補足】app_context=true のクリック本体。click / double_click（count=2 を付けて委譲）から呼ばれる。
// 通常経路より「必ず正確なウィンドウを要求し、送る手段を事前に 1 つに決める」厳格な設計。手順:
//   1. pid・要素指定を解決し、window_id が無ければ拒否。button/count を検証。
//   2. 要素があれば AX 操作一覧を読む（完全に読めなければ拒否）。AX 操作で済むか（action）、
//      編集可能なテキスト欄へのフォーカス設定で済むか（editable_focus）を判定。
//   3. どちらでもなければポインター操作。要素の見えている部分の中心または x,y を画面座標に変換し、
//      ウィンドウ外なら拒否する。
//   4. 背面なら gate_background_window_action で可否判定し、カーソル演出の後に gate_again で再確認
//      （演出の間に状況が変わっていないか）。
//   5. focus_guard で囲んで送信。AX 操作 / フォーカス設定 / ポインター（前面は HID、背面は app_pointer）。
//   6. ウィンドウ変化を観測し、結果と ActionExecutionRecord を返す。AX 操作がエラーを返しても
//      新しいウィンドウが開いていれば「アプリは変化した」として成功扱いにする。
pub(super) async fn invoke_app_click(state: Arc<ToolState>, args: Value) -> ToolResult {
    use cua_driver_core::background_input::BackgroundAction;
    use cua_driver_core::element_token::{resolve_element_args, ResolvedElement};
    use cua_driver_core::tool_args::ArgsExt;
    let pid = match args.require_i32("pid") {
        Ok(pid) => pid,
        Err(error) => return error,
    };
    let window = args.opt_u64("window_id").map(|id| id as u32);
    let resolved = match resolve_element_args(
        pid,
        args.opt_u64("element_index").map(|id| id as usize),
        args.opt_str("element_token").as_deref(),
        args.opt_str("snapshot_id").as_deref(),
        window,
        "click",
    ) {
        Ok(value) => value,
        Err(error) => return error,
    };
    let element_cache = crate::ax::cache::BoundElementCache::from_resolved(&resolved);
    let (index, window) = match resolved {
        ResolvedElement::None => (None, window),
        ResolvedElement::Element {
            window_id,
            element_index,
            ..
        } => (Some(element_index), window_id),
    };
    let Some(window_id) = window else {
        return ToolResult::error("app click requires its exact window");
    };
    let button = args.str_or("button", "left");
    let native_button = match button.as_str() {
        "left" => crate::input::mouse::DragButton::Left,
        "right" => crate::input::mouse::DragButton::Right,
        "middle" => crate::input::mouse::DragButton::Middle,
        _ => return ToolResult::error("click button must be left, right, or middle"),
    };
    let count = args.u64_or("count", 1) as usize;
    if count == 0 {
        return ToolResult::error("click.count must be at least 1");
    }
    let modifiers = args.str_array("modifier");
    let delivery_mode = super::DeliveryMode::parse(args.opt_str("delivery_mode").as_deref());
    let foreground = delivery_mode.is_foreground();
    let element = if let Some(index) = index {
        match element_cache.get_element_retained(pid, window_id, index) {
            Some(element) => Some(element),
            None => {
                return ToolResult::error("app click element is stale; getState before clicking")
            }
        }
    } else {
        None
    };
    let element_ptr = element.as_ref().map(|element| element.as_ptr());
    let actions = if let Some(pointer) = element_ptr {
        match tokio::task::spawn_blocking(move || unsafe {
            crate::ax::bindings::copy_action_names_with_status(pointer as AXUIElementRef)
        })
        .await
        {
            Ok(actions) if actions.complete => actions.actions,
            Ok(_) => {
                return ToolResult::error(
                    "click actions could not be read completely; getState before retrying",
                )
            }
            Err(error) => return ToolResult::error(format!("click target read failed: {error}")),
        }
    } else {
        Vec::new()
    };
    let action = app_semantic_action(&actions, &button, count, !modifiers.is_empty());
    let editable_focus =
        if action.is_none() && button == "left" && count == 1 && modifiers.is_empty() {
            if let Some(pointer) = element_ptr {
                match tokio::task::spawn_blocking(move || unsafe {
                    let element = pointer as AXUIElementRef;
                    let role = copy_string_attr(element, "AXRole")?;
                    let libreoffice_text_area = role == "AXTextArea"
                        && apps::bundle_id_for_pid(pid).as_deref()
                            == Some("org.libreoffice.script");
                    ((is_editable_focus_role(&role) || libreoffice_text_area)
                        && is_attribute_settable(element, "AXValue")
                        && is_attribute_settable(element, "AXFocused"))
                    .then_some(role)
                })
                .await
                {
                    Ok(role) => role,
                    Err(error) => {
                        return ToolResult::error(format!("click target read failed: {error}"))
                    }
                }
            } else {
                None
            }
        } else {
            None
        };
    let accessibility = action.is_some() || editable_focus.is_some();
    if !foreground && !accessibility {
        if let Some(refusal) = libreoffice_pixel_refusal(apps::bundle_id_for_pid(pid).as_deref()) {
            return refusal;
        }
    }
    let route = if accessibility {
        BackgroundAction::AxSemantic
    } else {
        BackgroundAction::WindowPointer
    };
    let lease = if foreground {
        None
    } else {
        match super::gate_background_window_action(pid, window_id, element_ptr, route).await {
            Ok(lease) => Some(lease),
            Err(error) => return error,
        }
    };
    let cursor_key = super::cursor_tools::resolve_cursor_key(&args);
    let element_rect = if let Some(pointer) = element_ptr {
        match tokio::task::spawn_blocking(move || unsafe {
            element_screen_rect(pointer as AXUIElementRef)
        })
        .await
        {
            Ok(point) => point,
            Err(error) => return ToolResult::error(format!("click target read failed: {error}")),
        }
    } else {
        None
    };
    let pointer_target = if !accessibility {
        let frame = match super::px_frame::resolve_or_refuse(window_id).await {
            Ok(frame) => frame,
            Err(error) => return error,
        };
        let (sx, sy, wx, wy) = if let Some(rect) = element_rect {
            let Some((x, y)) = app_element_click_point(
                rect,
                [
                    frame.bounds.x,
                    frame.bounds.y,
                    frame.bounds.width,
                    frame.bounds.height,
                ],
            ) else {
                return ToolResult::error("click element has no visible frame in its exact window");
            };
            (x, y, x - frame.bounds.x, y - frame.bounds.y)
        } else if index.is_none() {
            let (Some(x), Some(y)) = (args.opt_f64("x"), args.opt_f64("y")) else {
                return ToolResult::error("app click requires an element or x and y");
            };
            let ratio = state
                .resize_registry
                .ratio(pid, Some(window_id))
                .unwrap_or(1.0);
            frame.to_screen(x * ratio, y * ratio)
        } else {
            return ToolResult::error("click element has no clickable frame");
        };
        if ![sx, sy, wx, wy].iter().all(|v| v.is_finite())
            || wx < 0.0
            || wy < 0.0
            || wx > frame.bounds.width
            || wy > frame.bounds.height
        {
            return ToolResult::error("click point is outside its exact window");
        }
        Some(((sx, sy), (wx, wy)))
    } else {
        None
    };
    let point = element_rect.map(|[x, y, width, height]| (x + width / 2.0, y + height / 2.0));
    if let Some((x, y)) = pointer_target.map(|target| target.0).or(point) {
        crate::cursor::overlay::send_command(
            cursor_key.clone(),
            cursor_overlay::OverlayCommand::PinAbove(window_id as u64),
        );
        crate::cursor::overlay::animate_cursor_to(cursor_key.clone(), x, y).await;
        state.cursor_registry.update_position(&cursor_key, x, y);
        crate::cursor::overlay::send_command(
            cursor_key,
            cursor_overlay::OverlayCommand::ClickPulse { x, y },
        );
    }
    if let Some(lease) = &lease {
        if let Err(error) = lease.gate_again(window_id, element_ptr, route).await {
            return error;
        }
    }
    let prior_front = apps::frontmost_pid();
    let snapshot = if foreground {
        WindowChangeDetector::snapshot_without_suppression(prior_front)
    } else {
        WindowChangeDetector::snapshot(prior_front)
    };
    let result = focus_guard::with_focus_suppressed(
        if foreground { None } else { Some(pid) },
        prior_front,
        "app.click",
        || async move {
            tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
                let dispatch = || -> anyhow::Result<()> {
                    if let Some(action) = action {
                        let status = unsafe {
                            crate::ax::bindings::perform_action(
                                element_ptr.unwrap() as AXUIElementRef,
                                action,
                            )
                        };
                        if status != kAXErrorSuccess {
                            return Err(UnconfirmedAxAction { action, status }.into());
                        }
                        Ok(())
                    } else if let Some(role) = &editable_focus {
                        if role == "AXTextArea" {
                            if !foreground {
                                crate::input::skylight::prepare_background_keyboard(pid, window_id)?;
                            }
                            anyhow::ensure!(
                                unsafe { super::select_text::read_range(element_ptr.unwrap() as AXUIElementRef) }.is_some(),
                                "Writer caret is unavailable before focus"
                            );
                        }
                        focus_editable_control(element_ptr.unwrap() as AXUIElementRef, pid, role)
                            .map(|_| ())
                    } else {
                        let (point, local) = pointer_target.unwrap();
                        let modifiers: Vec<&str> = modifiers.iter().map(String::as_str).collect();
                        if foreground {
                            prepare_app_pointer(pid, window_id, point.0, point.1)?;
                            return crate::input::mouse::click_at_xy_desktop_with_modifiers_preserving_cursor(
                                point.0,
                                point.1,
                                count,
                                &button,
                                &modifiers,
                            );
                        }
                        crate::input::app_pointer::click_button(
                            pid,
                            window_id,
                            point,
                            local,
                            count,
                            &modifiers,
                            native_button,
                        )
                    }
                };
                if foreground && !accessibility {
                    crate::input::skylight::with_foreground_hid_activation(pid, window_id, dispatch)
                } else if foreground {
                    crate::input::skylight::with_foreground_assist(pid, window_id, dispatch)?;
                    Ok(())
                } else {
                    dispatch()
                }
            })
            .await
        },
    )
    .await;
    // Preserve the existing post-action observation interval so menu-close
    // notifications arrive before the next app observation.
    // 操作後の既存の観測間隔を保つ。
    // 次にアプリの状態を観測する前に、メニューが閉じた通知が届くようにするため。
    let changes = super::finish_window_observation(snapshot, &args).await;
    match result {
        Ok(Ok(())) => ToolResult::text(format!("Click dispatched.{}", changes.result_suffix()))
            .with_structured(serde_json::json!({
                "path": if accessibility { "ax" } else { "cgevent" }, "verified": false, "effect": "unverifiable"
            }))
            .with_action_record(app_click_record(accessibility, foreground)),
        Ok(Err(error)) if error.is::<UnconfirmedAxAction>() => {
            unconfirmed_ax_result(error.downcast_ref().unwrap(), index, foreground)
        }
        Ok(Err(_)) if action.is_some() && changes.new_windows.iter().any(|window| window.pid == pid) => ToolResult::text(format!(
            "Click changed the app.{}",
            changes.result_suffix()
        ))
        .with_structured(serde_json::json!({
            "path": if action.is_some() { "ax" } else { "cgevent" }, "verified": false, "effect": "unverifiable"
        }))
        .with_action_record(app_click_record(action.is_some(), foreground)),
        Ok(Err(error)) => ToolResult::error(format!("click failed: {error}")),
        Err(error) => ToolResult::error(format!("click task failed: {error}")),
    }
}

// ── AX click implementation (blocking) ───────────────────────────────────────
// AX によるクリックの実装。
// ブロッキング処理。

// 【補足】テキスト欄/コンボボックスに AXFocused=true を設定し、実際にフォーカスが移ったかを読み戻して確認する。
// 戻り値の bool は「フォーカス移動を確認できたか」。設定自体がエラーなら UnconfirmedAxAction を返す。
fn focus_editable_control(element: AXUIElementRef, pid: i32, role: &str) -> anyhow::Result<bool> {
    let before = unsafe { copy_string_attr(element, "AXValue") }
        .ok_or_else(|| anyhow::anyhow!("editable control value unavailable before focus"))?;
    let err = unsafe { set_bool_attr_true(element, "AXFocused") };
    if err != kAXErrorSuccess {
        return Err(UnconfirmedAxAction {
            action: "AXFocused",
            status: err,
        }
        .into());
    }

    let Some(focused) = (unsafe { focused_element_of_pid(pid) }) else {
        return Ok(false);
    };
    let mut matches = unsafe { CFEqual(focused as CFTypeRef, element as CFTypeRef) != 0 };
    // AppKit may put the first responder on the combo's embedded editor.
    // AppKit では、コンボボックス内のエディターがファーストレスポンダーになる場合がある。
    if !matches
        && role == "AXComboBox"
        && unsafe { copy_string_attr(focused, "AXRole") }.as_deref() == Some("AXTextField")
    {
        if let Some(parent) = unsafe { copy_element_attr(focused, "AXParent") } {
            matches = unsafe { CFEqual(parent as CFTypeRef, element as CFTypeRef) != 0 };
            unsafe { CFRelease(parent as CFTypeRef) };
        }
    }
    unsafe { CFRelease(focused as CFTypeRef) };
    Ok(matches
        && unsafe { copy_string_attr(element, "AXValue") }.as_deref() == Some(before.as_str()))
}

/// Returns `(summary_text, needs_webkit_delay, suspected_noop,
/// interaction_verified, selection_via_pixel)`.
///
/// `suspected_noop` is true when the element did not advertise the action we
/// dispatched — AXUIElementPerformAction returns success regardless, so this is
/// the driver's only signal that the press likely did nothing. The caller turns
/// it into `effect: "suspected_noop"` + an escalation hint so the agent crosses
/// to the vision/pixel path instead of trusting a hollow success.
///
/// 要約文、WebKit 用の待機が必要か、無効な操作と疑われるか、
/// 効果を確認できたか、ピクセル経由で選択したか、の順の組を返す。
///
/// 送った操作が要素の公開する一覧にない場合は suspected_noop を true にする。
/// AXUIElementPerformAction はそれでも成功を返すため、何も
/// 起きなかった可能性を示すドライバー側の手掛かりはこれしかない。
/// 呼び出し元が effect に suspected_noop を設定し、次の操作の候補を示すことで、
/// エージェントが見かけだけの成功を信じず、画像やピクセルで指定する方法に移れるようにする。
fn perform_ax_click(
    element_ptr: usize,
    idx: usize,
    pid: i32,
    window_id: u32,
    action_str: &str,
    cursor_key: &str,
    selection_pixel: Option<SelectionPixelTarget>,
    modifiers: &[String],
    foreground: bool,
) -> anyhow::Result<(String, bool, bool, bool, bool)> {
    let element = element_ptr as AXUIElementRef;

    let advertised = unsafe { copy_action_names(element) };
    let ax_action = if matches!(action_str, "press" | "click") {
        preferred_click_action(&advertised).unwrap_or("AXPress")
    } else {
        map_action(action_str)
    };

    // Check the live value immediately before dispatch. Foreground assist can
    // enable menu items that were disabled in the cached snapshot, while a
    // background transition can disable them after that snapshot. macOS may
    // otherwise return success for a disabled action that did nothing.
    // 実行する直前に現在の値を確認する。
    // キャッシュした時点で無効だったメニュー項目が、前面に移したことで有効に
    // なる場合も、逆にバックグラウンドへの移行後に無効になる場合もある。
    // 確認しなければ、無効な操作で何も起きなくても macOS が成功を返すことがある。
    crate::input::ax_actions::ensure_ax_action_enabled(element_ptr, ax_action)?;

    let role = unsafe { copy_string_attr(element, "AXRole") }.unwrap_or_default();
    let title = unsafe { copy_string_attr(element, "AXTitle") }.unwrap_or_default();

    if ax_action == "AXPress"
        && modifiers.is_empty()
        && is_editable_focus_role(&role)
        && !advertised.iter().any(|action| action == "AXPress")
        && unsafe { is_attribute_settable(element, "AXValue") }
        && unsafe { is_attribute_settable(element, "AXFocused") }
    {
        let confirmed = focus_editable_control(element, pid, &role)?;
        return Ok((
            if confirmed {
                format!(
                    "✅ Focused editable {role} [{idx}] \"{title}\"; confirmed focus on the \
                 control or a combo's direct text editor, with AXValue unchanged."
                )
            } else {
                format!("Sent AXFocused to editable {role} [{idx}]. Focus/value readback did not confirm the result; observe before another action. This request was not replayed.")
            },
            false,
            false,
            confirmed,
            false,
        ));
    }

    // A click on an AppKit collection item is frequently represented by a
    // label child or row that does not advertise AXPress. Prefer a bounded,
    // read-back-verified AXSelected write over dispatching a known hollow press
    // or forcing the caller onto a less stable pixel coordinate.
    // AppKit のコレクション項目は、AXPress を公開しない子ラベルや行として表されることが多い。
    // 効果がないと分かっている押下を送ったり、安定性に欠けるピクセル座標を指定させたりせず、
    // 範囲を限定して AXSelected を書き込み、値を読み戻して選択を確認する方法を優先する。
    if ax_action == "AXPress" && !advertised.iter().any(|action| action == ax_action) {
        if modifiers.is_empty() {
            if let Some(selected_role) =
                crate::input::ax_actions::select_nearest_container(element_ptr)?
            {
                return Ok((
                    format!(
                        "✅ Selected nearest {selected_role} for [{idx}] {role} \"{title}\"; \
                         confirmed AXSelected=true."
                    ),
                    false,
                    false,
                    true,
                    false,
                ));
            }
        }

        if let (Some(target), Some(selection)) = (
            selection_pixel,
            crate::input::ax_actions::capture_nearest_container_selection(element_ptr),
        ) {
            let selected_role = selection.role().to_owned();
            let Some((before, _)) = selection.observe() else {
                anyhow::bail!("selection target stopped exposing AXSelected before delivery");
            };
            let modifier_refs: Vec<&str> = modifiers.iter().map(String::as_str).collect();
            if foreground && !modifier_refs.is_empty() {
                crate::input::mouse::click_at_xy_desktop_with_modifiers_preserving_cursor(
                    target.screen_x,
                    target.screen_y,
                    1,
                    "left",
                    &modifier_refs,
                )?;
            } else {
                crate::input::mouse::click_at_xy_with_window_delivery(
                    pid,
                    target.screen_x,
                    target.screen_y,
                    target.window_x,
                    target.window_y,
                    window_id,
                    1,
                    &modifier_refs,
                    crate::input::mouse::WindowClickDelivery::from_foreground(foreground),
                )?;
            }
            // AppKit may publish a transient AXSelected transition while the
            // event queue is still resolving the gesture. Let it settle before
            // accepting a candidate, then require the same state to survive a
            // second observation. A modified selection additionally preserves
            // every peer that was selected before delivery.
            // AppKit がジェスチャーをイベントキューで処理している間に、AXSelected が一時的に変わることがある。
            // 選択候補を採用する前に状態が落ち着くのを待ち、2回目の観測でも同じ状態であることを確認する。
            // 修飾キー付きの選択では、操作前に選択されていた他の項目がすべて引き続き選択されていることも確かめる。
            std::thread::sleep(SELECTION_READBACK_SETTLE);
            let deadline = std::time::Instant::now() + SELECTION_READBACK_TIMEOUT;
            loop {
                if let Some((after, peers_preserved)) = selection.observe() {
                    let verified = selection_readback_confirms(
                        before,
                        after,
                        !modifiers.is_empty(),
                        peers_preserved,
                    );
                    if verified {
                        std::thread::sleep(SELECTION_READBACK_STABILITY);
                        if let Some((stable_after, stable_peers_preserved)) = selection.observe() {
                            if stable_after == after
                                && selection_readback_confirms(
                                    before,
                                    stable_after,
                                    !modifiers.is_empty(),
                                    stable_peers_preserved,
                                )
                            {
                                return Ok((
                                    format!(
                                        "✅ Selected nearest {selected_role} for [{idx}] {role} \
                                         \"{title}\"; AX selection write was unavailable, so a \
                                         coordinate click was delivered and confirmed by stable \
                                         AXSelected read-back."
                                    ),
                                    false,
                                    false,
                                    true,
                                    true,
                                ));
                            }
                        }
                    }
                }
                if std::time::Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(SELECTION_READBACK_POLL);
            }
            if modifiers.is_empty() {
                anyhow::bail!(
                    "coordinate click did not produce a stable AXSelected transition; \
                     retry after a fresh snapshot"
                );
            }
            anyhow::bail!(
                "foreground modified coordinate click did not produce a stable AXSelected \
                 transition while preserving the prior selection; take a fresh snapshot \
                 before retrying"
            );
        }
    }

    if ax_action == "AXPress" && !advertised.iter().any(|action| action == ax_action) {
        let target = selection_pixel.ok_or_else(|| {
            anyhow::anyhow!("element has no click action and no proven window-pointer target")
        })?;
        let modifier_refs: Vec<&str> = modifiers.iter().map(String::as_str).collect();
        if foreground && !modifier_refs.is_empty() {
            crate::input::mouse::click_at_xy_desktop_with_modifiers_preserving_cursor(
                target.screen_x,
                target.screen_y,
                1,
                "left",
                &modifier_refs,
            )?;
        } else {
            crate::input::mouse::click_at_xy_with_window_delivery(
                pid,
                target.screen_x,
                target.screen_y,
                target.window_x,
                target.window_y,
                window_id,
                1,
                &modifier_refs,
                crate::input::mouse::WindowClickDelivery::from_foreground(foreground),
            )?;
        }
        return Ok((
            format!(
                "Posted window-pointer click on [{idx}] {role} \"{title}\"; observe to confirm."
            ),
            false,
            false,
            false,
            true,
        ));
    }

    let err = unsafe { crate::ax::bindings::perform_action(element, ax_action) };
    if err != crate::ax::bindings::kAXErrorSuccess {
        return Err(UnconfirmedAxAction {
            action: ax_action,
            status: err,
        }
        .into());
    }

    let mut summary = format!("✅ Performed {ax_action} on [{idx}] {role} \"{title}\".");

    // AXPopUpButton: list available options, redirect to set_value.
    // AXPopUpButton の場合は選択可能な項目を列挙し、set_value を使うよう案内する。
    if role == "AXPopUpButton" {
        let children = unsafe { copy_children(element) };
        if !children.is_empty() {
            let options: Vec<String> = children
                .iter()
                .filter_map(|&child| {
                    let t = unsafe { copy_string_attr(child, "AXTitle") }.unwrap_or_default();
                    let v = unsafe { copy_string_attr(child, "AXValue") }.unwrap_or_default();
                    if t.is_empty() && v.is_empty() {
                        return None;
                    }
                    Some(if v.is_empty() || v == t {
                        format!("\"{t}\"")
                    } else {
                        format!("\"{t}\" (value: {v})")
                    })
                })
                .collect();
            for &child in &children {
                unsafe {
                    CFRelease(child as _);
                }
            }

            if !options.is_empty() {
                let opt_list = options.join(", ");
                summary.push_str(
                    "\n\n⚠️ This is a popup/select button. The native macOS menu closes \
                     immediately when the window is in the background. Do NOT use click \
                     again — instead, use:\n  set_value(pid, window_id, element_index, value)\n\
                     Available options: [",
                );
                summary.push_str(&opt_list);
                summary.push(']');
            }
        }
    }

    // Advertised-action warning: non-fatal but surfaces likely no-ops. Also the
    // machine-readable `suspected_noop` signal returned to the caller.
    // 要素がその操作を公開していなければ警告する。
    // 致命的なエラーではないが、効果がなかった可能性を示す。
    // 呼び出し元にも機械可読な suspected_noop として返す。
    let suspected_noop = !advertised.contains(&ax_action.to_string());
    if suspected_noop {
        let adv_list = if advertised.is_empty() {
            "none".into()
        } else {
            advertised.join(", ")
        };
        summary.push_str(&format!(
            "\n⚠️ Element does not advertise {ax_action} (actions: {adv_list}). \
             Action may have been a no-op."
        ));
    }

    // WebKit DOM focus settle: 800 ms for text inputs (returned to async caller).
    // WebKit の DOM のフォーカスが落ち着くまで、テキスト入力では800ミリ秒待つ。
    // その情報を非同期の呼び出し元に返す。
    let needs_webkit_delay =
        ax_action == "AXPress" && (role == "AXTextField" || role == "AXTextArea");

    // Show focus-rect highlight around the element (matches Swift showFocusRect).
    // Also move the cursor to the element center so the glide animation plays.
    // Swift の showFocusRect と同じく、要素の周囲にフォーカス枠を表示する。
    // 移動アニメーションを再生するため、カーソルも要素の中心に移す。
    if let Some(rect) = unsafe { element_screen_rect(element) } {
        // Drive THIS session's cursor (threaded in via `cursor_key`), matching
        // the keyed glide already played in the invoke body above. The keyed
        // glide already played on the session's cursor in the invoke body.
        // cursor_key で渡された、このセッションのカーソルを使う。
        // 上の invoke 本体ですでに同じキーのセッションカーソルを
        // 滑らかに移動させているため、それと同じものを操作する。
        crate::cursor::overlay::send_command(
            cursor_key.to_owned(),
            cursor_overlay::OverlayCommand::ShowFocusRect(Some(rect)),
        );
        // Animate cursor to element center.
        // 要素の中心までカーソルを滑らかに移動する。
        let cx = rect[0] + rect[2] / 2.0;
        let cy = rect[1] + rect[3] / 2.0;
        crate::cursor::overlay::send_command(
            cursor_key.to_owned(),
            cursor_overlay::OverlayCommand::ClickPulse { x: cx, y: cy },
        );
    }
    let _ = pid;
    let _ = window_id; // used by caller context
                       // 呼び出し元のコンテキストで使う。

    Ok((summary, needs_webkit_delay, suspected_noop, false, false))
}

#[cfg(test)]
mod selection_fallback_tests {
    // 【補足】選択状態の読み戻し判定 selection_readback_confirms() の真理値表テスト。
    // 引数は (クリック前の選択, クリック後の選択, 修飾キーあり, 他の選択行が保たれたか)。
    use super::selection_readback_confirms;

    #[test]
    fn plain_click_requires_selected_readback() {
        assert!(selection_readback_confirms(false, true, false, true));
        assert!(selection_readback_confirms(true, true, false, true));
        assert!(!selection_readback_confirms(false, false, false, true));
    }

    #[test]
    fn modified_click_requires_a_transition_and_preserves_prior_selection() {
        assert!(selection_readback_confirms(false, true, true, true));
        assert!(selection_readback_confirms(true, false, true, true));
        assert!(!selection_readback_confirms(true, true, true, true));
        assert!(!selection_readback_confirms(false, true, true, false));
    }
}

fn map_action(action: &str) -> &'static str {
    match action.to_lowercase().as_str() {
        "press" | "click" => "AXPress",
        "show_menu" | "right_click" => "AXShowMenu",
        "pick" => "AXPick",
        "confirm" => "AXConfirm",
        "cancel" => "AXCancel",
        "open" => "AXOpen",
        _ => "AXPress",
    }
}

// ── Tests ────────────────────────────────────────────────────────────────────
// テスト。

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn libreoffice_pixel_refusal_is_pre_dispatch_and_does_not_match_other_apps() {
        let result = libreoffice_pixel_refusal(Some("org.libreoffice.script")).unwrap();
        assert_eq!(result.is_error, Some(true));
        let structured = result.structured_content.unwrap();
        assert_eq!(structured["code"], "background_unavailable");
        assert_eq!(structured["effect"], "refused");
        assert_eq!(structured["sent"], false);
        assert_eq!(structured["toolkit"], "libreoffice-vcl");
        for other in [
            None,
            Some("com.apple.TextEdit"),
            Some("org.libreoffice.script.helper"),
        ] {
            assert!(libreoffice_pixel_refusal(other).is_none());
        }
    }

    // 【補足】AX 操作がエラーを返したとき、「エラー」ではなく「送信済みだが効果不明」と報告することを検証する。
    // 背面なら配送方法は background、前面なら実際に前面化できたか不明なので unknown になる。
    #[test]
    fn attempted_ax_error_publishes_uncertainty_without_confirming_delivery() {
        let error = UnconfirmedAxAction {
            action: "AXPress",
            status: -25200,
        };
        for (foreground, expected_delivery) in [(false, "background"), (true, "unknown")] {
            let result = unconfirmed_ax_result(&error, Some(1), foreground);
            assert_ne!(result.is_error, Some(true));
            assert_eq!(result.structured_content.as_ref().unwrap()["sent"], true);
            let record = result.action_record.unwrap();
            assert!(record.evidence.is_empty());
            let public = serde_json::to_value(record.public_result().unwrap()).unwrap();
            assert_eq!(public["effect"], "unverifiable");
            assert_eq!(public["route"], "accessibility");
            assert_eq!(public["delivery"]["mode"], expected_delivery);
        }
    }

    // 【補足】app_click_record() が要求した配送方法をそのまま記録し、効果の証拠（evidence）を持たないこと、
    // AX 操作 + 前面指定のときだけ実際の配送が unknown になることを 4 通りの組み合わせで確認する。
    #[test]
    fn app_click_records_the_selected_delivery_without_effect_evidence() {
        for (accessibility, foreground, expected) in [
            (true, false, "background"),
            (false, false, "background"),
            (true, true, "unknown"),
            (false, true, "foreground"),
        ] {
            let record = app_click_record(accessibility, foreground);
            assert_eq!(
                record.requested_delivery,
                if foreground {
                    RequestedDelivery::Foreground
                } else {
                    RequestedDelivery::Background
                }
            );
            assert!(record.evidence.is_empty());
            let public = serde_json::to_value(record.public_result().unwrap()).unwrap();
            assert_eq!(public["effect"], "unverifiable");
            assert_eq!(public["delivery"]["mode"], expected);
        }
    }

    // 【補足】要素がウィンドウからはみ出している場合（縦長のテキスト領域、上にはみ出した要素など）に、
    // ウィンドウ内に見えている部分の中心が選ばれることを具体的な座標で確認する。
    #[test]
    fn app_element_click_uses_the_part_inside_its_window() {
        let window = [195.0, 92.0, 656.0, 422.0];
        assert_eq!(
            app_element_click_point([195.0, 124.0, 656.0, 1344.0], window),
            Some((523.0, 319.0)),
        );
        assert_eq!(
            app_element_click_point([200.0, 130.0, 100.0, 40.0], window),
            Some((250.0, 150.0)),
        );
        assert_eq!(
            app_element_click_point([100.0, -500.0, 400.0, 700.0], window),
            Some((347.5, 146.0)),
        );
    }

    // 【補足】ウィンドウと重ならない矩形（下端・右端にちょうど接するだけのものを含む）、幅や高さが 0 以下、
    // NaN/無限大の矩形では None になる（＝誤った場所をクリックしない）ことを確認する。
    #[test]
    fn app_element_click_rejects_non_overlapping_and_invalid_frames() {
        let window = [195.0, 92.0, 656.0, 422.0];
        for rect in [
            [195.0, 514.0, 656.0, 100.0],
            [851.0, 92.0, 100.0, 422.0],
            [200.0, 130.0, 0.0, 40.0],
            [200.0, 130.0, 100.0, -40.0],
            [f64::NAN, 130.0, 100.0, 40.0],
            [200.0, 130.0, f64::INFINITY, 40.0],
        ] {
            assert_eq!(app_element_click_point(rect, window), None);
        }
    }

    // 【補足】要素が公開する操作に応じて AXPick > AXPress の優先順で選ばれ、どちらも無ければ None になることを確認する。
    #[test]
    fn implicit_click_selects_an_advertised_action_before_dispatch() {
        for (actions, expected) in [
            (vec![], None),
            (vec!["AXShowMenu"], None),
            (vec!["AXPress"], Some("AXPress")),
            (vec!["AXPick"], Some("AXPick")),
            (vec!["AXPress", "AXPick"], Some("AXPick")),
        ] {
            let actions = actions.into_iter().map(str::to_owned).collect::<Vec<_>>();
            assert_eq!(preferred_click_action(&actions), expected);
        }
    }

    // 【補足】右/中央ボタン、ダブルクリック、修飾キー付きは AX 操作に置き換えない（ポインター操作が必要）ことを確認する。
    #[test]
    fn only_single_unmodified_left_clicks_use_advertised_semantic_actions() {
        let press = vec!["AXPress".to_owned()];
        let pick = vec!["AXPress".to_owned(), "AXPick".to_owned()];
        assert_eq!(app_semantic_action(&[], "left", 1, false), None);
        assert_eq!(
            app_semantic_action(&press, "left", 1, false),
            Some("AXPress")
        );
        assert_eq!(app_semantic_action(&pick, "left", 1, false), Some("AXPick"));
        for (button, count, modified) in [
            ("right", 1, false),
            ("middle", 1, false),
            ("left", 2, false),
            ("left", 1, true),
        ] {
            assert_eq!(app_semantic_action(&press, button, count, modified), None);
        }
    }

    // 【補足】フォーカス設定だけで済ませる対象は 1 行入力（AXTextField）とコンボボックスに限ることを確認する。
    // 一般のテキスト領域（AXTextArea）は LibreOffice Writer の特別扱いを除き対象外。
    #[test]
    fn generic_text_areas_do_not_use_field_focus_shortcut() {
        assert!(!is_editable_focus_role("AXTextArea"));
        for role in ["AXTextField", "AXComboBox"] {
            assert!(is_editable_focus_role(role));
        }
        for role in ["AXStaticText", "AXButton", "AXWebArea"] {
            assert!(!is_editable_focus_role(role));
        }
    }

    /// Surface 5: schema must advertise the new `button` field with the three
    /// canonical values and default to "left". Hermes / Codex / Claude Code
    /// consumers branch on this enum being present.
    ///
    /// Surface 5 のスキーマは、新しい button フィールドの
    /// 標準の3種類の値と、既定の left を公開する必要がある。
    /// Hermes、Codex、Claude Code の利用側はこの列挙値の有無で処理を分ける。
    #[test]
    fn schema_advertises_button_enum() {
        let d = def();
        let props = d.input_schema.get("properties").expect("properties");
        let button = props.get("button").expect("button field present");
        let kind = button.get("type").and_then(|v| v.as_str());
        assert_eq!(kind, Some("string"));
        let enum_vals: Vec<&str> = button
            .get("enum")
            .and_then(|v| v.as_array())
            .expect("button.enum present")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(enum_vals.contains(&"left"));
        assert!(enum_vals.contains(&"right"));
        assert!(enum_vals.contains(&"middle"));
    }

    /// Surface 5 hard constraint: the tool description must mention the
    /// `button` argument and the "left" default so MCP introspection (which
    /// pipes description into LLM prompts) carries the back-compat note.
    ///
    /// Surface 5 の必須要件。
    /// ツールの説明文に button 引数と既定の left を明記する。
    /// MCP がツールの説明を LLM のプロンプトに取り込んだときにも、
    /// 従来のクライアントとの互換性に関する情報が伝わるようにするため。
    #[test]
    fn description_mentions_button_default() {
        let d = def();
        let desc = d.description.to_ascii_lowercase();
        assert!(
            desc.contains("button"),
            "description should mention button arg"
        );
        assert!(
            desc.contains("left"),
            "description should mention left default"
        );
        assert!(
            desc.contains("middle"),
            "description should mention middle button"
        );
    }

    /// Existing default behaviour preserved: no `button` field on the call →
    /// resolves to "left" inside invoke. We can't drive the AX path without a
    /// live macOS Window Server, but we CAN check the same arg-parsing logic
    /// the invoke uses produces "left" for empty / absent input.
    ///
    /// 従来の既定動作を保つ。
    /// 呼び出しに button がなければ invoke 内で left になる。
    /// 実行中の macOS Window Server なしでは AX 経路を操作できないが、
    /// invoke と同じ引数解析が、空または省略時に left を返すことは確かめられる。
    #[test]
    fn button_defaults_to_left_when_absent() {
        use cua_driver_core::tool_args::ArgsExt;
        let args = serde_json::json!({ "pid": 1234 });
        let button_str_raw = args.str_or("button", "left").to_lowercase();
        let resolved = if button_str_raw.is_empty() {
            "left".to_string()
        } else {
            button_str_raw
        };
        assert_eq!(resolved, "left");
    }

    /// Round-trip the three canonical values through the same parse the invoke
    /// uses, so any future refactor that changes str_or semantics breaks here
    /// before it breaks consumers.
    ///
    /// 3種類の標準値を invoke と同じ処理で解析し、どれも元の値を保つか確認する。
    /// 将来 str_or の動作を変えてしまったときは、利用側に影響が出る前にこのテストで検出する。
    #[test]
    fn button_round_trips_right_and_middle() {
        use cua_driver_core::tool_args::ArgsExt;
        for v in ["left", "right", "middle"] {
            let args = serde_json::json!({ "pid": 1234, "button": v });
            let s = args.str_or("button", "left").to_lowercase();
            assert_eq!(s, v);
        }
    }

    /// Regression for the Swift→Rust port gap: only a raw background left
    /// click with an exact window may intentionally activate the target
    /// without raising it. Other background buttons retain strict suppression,
    /// and the explicit foreground rung owns its separate activation.
    ///
    /// Swift から Rust への移植時の抜けに対する回帰テスト。正確なウィンドウ指定付きの生の背面左クリックだけが、
    /// 対象を前面に上げずに意図的にアクティブ化してよい。他のボタンの背面クリックは厳格な抑制を保ち、
    /// 明示的な foreground 指定は独自のアクティブ化を行う。
    #[test]
    fn raw_background_left_click_restores_focus_without_raise_policy() {
        assert_eq!(
            pixel_activation_policy("left", false, true),
            PixelActivationPolicy::AllowTargetWithoutRaise
        );
        assert_eq!(
            pixel_activation_policy("left", false, false),
            PixelActivationPolicy::SuppressTarget
        );
        assert_eq!(
            pixel_activation_policy("right", false, true),
            PixelActivationPolicy::SuppressTarget
        );
        assert_eq!(
            pixel_activation_policy("middle", false, true),
            PixelActivationPolicy::SuppressTarget
        );
        assert_eq!(
            pixel_activation_policy("left", true, true),
            PixelActivationPolicy::ForegroundAssist
        );
    }

    /// The no-foreground contract must not depend on the private activation
    /// recipe reporting full success. If that recipe is unavailable or only
    /// partially succeeds but the target is nevertheless observed frontmost,
    /// restore the user's prior app.
    ///
    /// 「前面に出さない」という約束は、非公開のアクティブ化手順が完全成功を報告するかどうかに依存してはならない。
    /// その手順が使えない・一部しか成功しない場合でも、対象が最前面になったと観測されたら、
    /// ユーザーが元々使っていたアプリに戻す。
    /// 【補足】一方で、無関係なアプリが最前面になった場合や SuppressTarget の経路では None（何もしない）ことも確認する。
    #[test]
    fn failed_private_activation_still_restores_observed_target_focus() {
        assert_eq!(
            background_pixel_restore_pid(
                PixelActivationPolicy::AllowTargetWithoutRaise,
                Some(7),
                42,
                Some(42),
            ),
            Some(7)
        );

        assert_eq!(
            background_pixel_restore_pid(
                PixelActivationPolicy::AllowTargetWithoutRaise,
                Some(7),
                42,
                Some(99),
            ),
            None,
            "do not overwrite an unrelated app that became frontmost"
        );
        assert_eq!(
            background_pixel_restore_pid(
                PixelActivationPolicy::SuppressTarget,
                Some(7),
                42,
                Some(42),
            ),
            None,
            "strict-suppression paths retain their existing ownership"
        );
    }
}
