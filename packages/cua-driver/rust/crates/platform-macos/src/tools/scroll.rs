use async_trait::async_trait;
use core_foundation::base::{CFRelease, CFTypeRef};
use cua_driver_contract::{ScrollBy, ScrollDirection, ScrollInput};
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
    tool_args::parse_typed_projection,
};
use serde_json::Value;
use std::sync::Arc;

use crate::apps;
use crate::ax::bindings::{
    copy_children, copy_element_attr, copy_string_attr, element_screen_center, kAXErrorSuccess,
    perform_action, AXUIElementRef,
};
use crate::focus_guard;
use crate::window_change_detector::WindowChangeDetector;

use super::ToolState;

// 【補足】このファイルの役割: macOS 向け CUA ドライバーの `scroll` ツール。
// AI エージェントの「この要素/座標/画面をスクロールして」という依頼を、状況に応じて次の経路で実行する。
//   1. scope=desktop（pid/window_id なし）→ デスクトップ座標でホイールイベント（HID 経路）を送る。
//   2. Electron アプリをバックグラウンドで操作 → electron_reveal_scroll()（AX でコンテンツを表示させる）。
//   3. ネイティブの AXTextArea で上下方向 → scroll_native_text_area()（スクロールバーのボタンを AXPress）。
//   4. 要素または x,y の指定あり → 対象位置でマウスホイールの CGEvent を合成する。
//   5. 対象指定なし → PageUp/PageDown や矢印キーを送る（フォーカス中の領域だけが動く）。
// tools/mod.rs のツール登録処理で ScrollTool::new() として registry に登録される。
// 関連: input/mouse.rs（ホイール送信）、ax/reveal_scroll.rs（Electron 用）、focus_guard.rs（フォーカス奪取の抑制）。

/// Per-notch pixel step for the wheel path. `page` rolls a screenful-ish chunk,
/// `line` a few text lines — tuned to feel like a real wheel notch. Runtime
/// tuning deferred (host is screen-recording); centralized here for one-line edits.
///
/// ホイールを1目盛り回すごとのピクセル数。`page` ではほぼ1画面分、`line` では
/// テキスト数行分とし、実際のホイールの目盛りに近い感覚に調整している。ホストが画面を
/// 収録中なので実行中の調整は後回しにし、値は1行で変更できるようここにまとめる。
const WHEEL_STEP_LINE_PX: i32 = 120;
const WHEEL_STEP_PAGE_PX: i32 = 600;

/// Resolved pixel-wheel target in screen space, plus optional window-local
/// stamp + window id for backgrounded delivery.
///
/// ピクセル単位のホイール操作の対象を画面座標で表す。バックグラウンドで
/// の配送に使うウィンドウ内座標とウィンドウ ID も必要に応じて持つ。
struct WheelTarget {
    screen_x: f64,
    screen_y: f64,
    win_local: Option<(f64, f64)>,
    wid: Option<u32>,
}

// 【補足】「判定（gate）が Ok のときだけ action を実行する」小さなヘルパー。
// `gate?` は Err ならその場で呼び出し元へ Err を返す Rust の `?` 演算子（Java の例外伝播に近い）。
// 判定拒否時に AXScrollToVisible が実行されないことを tests モジュールで検証するため関数として切り出している。
fn after_exact_target_gate<T>(
    gate: Result<(), ToolResult>,
    action: impl FnOnce() -> T,
) -> Result<T, ToolResult> {
    gate?;
    Ok(action())
}

pub struct ScrollTool {
    state: Arc<ToolState>,
}

impl ScrollTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

// 【補足】ツール定義（LLM に見せる名前・説明・JSON Schema）を一度だけ生成してキャッシュする。
// description は LLM がどの経路（ホイール/キー操作）を選ぶか判断する材料になるため長めに書かれている。
static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "scroll".into(),
        description: "Scroll the target pid. Two paths, picked by how you address the scroll:\n\n\
            • **Targeted wheel path** — when you pass a target, either \
            `element_index`/`element_token` (preferred) or window-local `x, y` pixels: \
            the driver synthesizes a real mouse-wheel event (CGEventCreateScrollWheelEvent, \
            at that screen point. The renderer hit-tests the wheel at the \
            cursor, so the scroll lands on whatever element is under the point — exactly \
            like physically rolling the wheel over it. Use it to scroll a \
            nested `overflow:auto` region (e.g. a scrollable <div> with no tabindex): such \
            regions never take keyboard focus, so the keystroke path below no-ops on them. \
            Use this for inner/nested scrollers in web views. Background Electron \
            uses one native AX reveal instead of a wheel event, without activating \
            the window. The distance is approximate; observe afterward.\n\n\
            • **Keystroke path (focused region)** — when you pass NO target (just pid + \
            direction): synthesizes PageDown/PageUp (by='page') or Down/Up arrows \
            (by='line'); horizontal uses Left/Right arrows. Drives the focused / page \
            scroller only.\n\n\
            Mapping: by='page' → larger step; by='line' → smaller step; amount = number of \
            wheel notches (targeted path) or keystroke repetitions (keystroke path).".into(),
        input_schema: serde_json::json!({
            "type": "object",
            // `pid` conditionally required (validated in code), not pinned in the
            // schema — keeps the contract consistent across platforms.
            // `pid` は条件によって必須となり、コードで検証する。プラットフォーム間で
            // 仕様を統一するため、スキーマでは一律に必須とはしない。
            "required": ["direction"],
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "pid": { "type": "integer" },
                "direction": {
                    "type": "string",
                    "enum": ["up", "down", "left", "right"],
                    "description": "Scroll direction."
                },
                "by": {
                    "type": "string",
                    "enum": ["line", "page"],
                    "description": "Scroll granularity. Default: line."
                },
                "amount": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50,
                    "description": "Pixel-wheel path: number of wheel notches. Keystroke path: number of keystroke repetitions. Default: 3."
                },
                "window_id": { "type": "integer" },
                "app_context": { "type": "boolean", "description": "App-managed target context." },
                "element_index": cua_driver_core::tool_schema::element_index_schema(),
                "element_token": cua_driver_core::tool_schema::element_token_schema(),
                "snapshot_id": cua_driver_core::tool_schema::snapshot_id_schema(),
                "x": { "type": "number", "description": "Window-local screenshot X (top-left origin of the PNG from get_window_state). With `y`, routes through the pixel-wheel path at this point — use for a scrollable surface that isn't in the AX tree. Requires window_id to anchor the window→screen conversion." },
                "y": { "type": "number", "description": "Window-local screenshot Y. See `x`." },
                "scope": { "type": "string", "enum": ["window", "desktop"], "default": "window", "description": "Use desktop with x,y and no pid/window_id for native get_desktop_state screenshot coordinates." },
                "delivery_mode": cua_driver_core::tool_schema::delivery_mode_schema()
            },
            "additionalProperties": false
        }),
        read_only: false,
        destructive: false,
        idempotent: false,
        open_world: true,
    })
}

#[async_trait]
impl Tool for ScrollTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        // 【補足】経路 1: デスクトップ全体のスクリーンショット座標でスクロールする場合。
        // ScrollInput（cua_driver_contract の型付き入力）に変換してから、方向を変位の符号に変換し、
        // 特定アプリを経由せずデスクトップ座標でホイールイベントを送る。
        if args.opt_str("scope").as_deref() == Some("desktop")
            && args.get("pid").is_none()
            && args.get("window_id").is_none()
        {
            let input = match parse_typed_projection::<ScrollInput>("scroll", &args) {
                Ok(input) => input,
                Err(result) => return result,
            };
            let (x, y) = (input.x, input.y);
            let direction = input.direction.as_str();
            let by = input.by.unwrap_or(ScrollBy::Line).as_str();
            let amount = input.amount.unwrap_or(3).clamp(1, 50) as usize;
            let step = if input.by == Some(ScrollBy::Page) {
                WHEEL_STEP_PAGE_PX
            } else {
                WHEEL_STEP_LINE_PX
            };
            let (delta_y, delta_x) = match input.direction {
                ScrollDirection::Down => (-step, 0),
                ScrollDirection::Up => (step, 0),
                ScrollDirection::Right => (0, -step),
                ScrollDirection::Left => (0, step),
            };
            let (x, y) = super::desktop_screenshot_point(x, y).await;
            let result = tokio::task::spawn_blocking(move || {
                crate::input::mouse::scroll_wheel_desktop(x, y, delta_y, delta_x, amount)
            })
            .await;
            return match result {
                Ok(Ok(())) => ToolResult::text(format!(
                    "Scrolled desktop {direction} by {by} × {amount} at ({x:.1}, {y:.1})."
                ))
                .with_structured(serde_json::json!({
                    "scope": "desktop",
                    "path": "hid",
                    "effect": "unverifiable"
                })),
                Ok(Err(error)) => ToolResult::error(format!("desktop scroll failed: {error}")),
                Err(error) => ToolResult::error(format!("desktop scroll task failed: {error}")),
            };
        }
        let pid = match args.require_i32("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        // delivery_mode: foreground briefly fronts the window before the
        // pixel-wheel dispatch (the explicit last resort for surfaces that drop
        // background CGEvents). Only the pixel-wheel path honors it; the
        // keystroke path is background-by-design and untouched.
        // delivery_mode が foreground の場合、ピクセル単位のホイールイベントを送る前に
        // 対象ウィンドウを一時的に最前面にする。バックグラウンドの CGEvent を受け付けない画面で
        // 明示的に選ぶ最後の手段であり、この設定が効くのはピクセル単位のホイール経路だけである。
        // キー操作の経路はバックグラウンドでの使用を前提とし、この設定の影響を受けない。
        let delivery_mode = super::DeliveryMode::parse(args.opt_str("delivery_mode").as_deref());
        // 【補足】Electron アプリ（VS Code、Slack 等）はバックグラウンドのホイールイベントを
        // 取りこぼすため、foreground 指定でない限り専用の AX 経路（electron_reveal_scroll）に回す。
        let electron_background =
            !delivery_mode.is_foreground() && crate::browser::ElectronJs::is_electron(pid);
        let direction = match args.require_str("direction") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let by = args.str_or("by", "line");
        let amount = args.u64_or("amount", 3) as usize;
        // Surface 6: element_token / element_index precedence.
        // Surface 6 における element_token と element_index の優先順位。
        let element_token_arg = args.opt_str("element_token");
        let window_id_arg = args.opt_u64("window_id").map(|v| v as u32);
        let element_index_arg = args.opt_u64("element_index").map(|v| v as usize);
        let resolved = match cua_driver_core::element_token::resolve_element_args(
            pid,
            element_index_arg,
            element_token_arg.as_deref(),
            args.opt_str("snapshot_id").as_deref(),
            window_id_arg,
            "scroll",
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

        // Resolve the pre-focus element pointer (if requested) outside
        // the suppression closure — only the focus_element() write itself
        // needs to run under suppression, the cache lookup does not.
        // Retain out of the cache so a concurrent get_window_state can't free
        // the element before the suppressed focus below dereferences it
        // (use-after-free → daemon crash). Guard lives to method end.
        // 事前にフォーカスを移す要素が指定された場合、抑制処理のクロージャーに入る前に
        // ポインターを解決する。抑制が必要なのは focus_element() による書き込みだけ
        // で、キャッシュの検索には不要。キャッシュから取り出した参照を保持し、
        // 後続のフォーカス処理が参照する前に並行する get_window_state が要素を解放し
        // てデーモンがクラッシュするのを防ぐ。ガードの寿命はこのメソッドの終了まで。
        let pre_focus_guard = if let (Some(idx), Some(wid)) = (element_index, window_id) {
            element_cache.get_element_retained(pid, wid, idx)
        } else {
            None
        };
        let pre_focus_ptr: Option<usize> = pre_focus_guard.as_ref().map(|g| g.as_ptr());

        // An element target was explicitly requested (element_index/element_token)
        // but couldn't be retained from the cache — the snapshot is stale. Fail
        // loudly instead of silently falling through to the keystroke/page
        // scroller below, which would scroll the wrong thing.
        // element_index または element_token で要素を明示的に指定したものの、キャッシュから
        // 参照を保持できなかった場合、スナップショットは古くなっている。別の対象をスクロールし
        // てしまうため、後続のキー操作やページスクロールへ黙って移らず、エラーを返す。
        if let Some(idx) = element_index {
            if pre_focus_guard.is_none() {
                return ToolResult::error(format!(
                    "Element index {idx} not found. Call get_window_state first."
                ));
            }
        }
        if electron_background {
            return electron_reveal_scroll(&self.state, pid, window_id, pre_focus_guard, &args)
                .await;
        }
        // 【補足】PID 単位の排他ロック（lease）。最初に必要になった経路で取得し、以降は
        // gate_again() で操作種別ごとに再判定するだけにして、同じロックを使い回す。
        // 先頭の `_` は未使用警告を抑える慣習だが、ここでは実際に読み書きしている。
        let mut _mutation_lease: Option<super::BackgroundMutationLease> = None;

        // AppKit exposes vertical scroll-bar buttons beneath the text area's
        // AXScrollArea parent. Pressing those controls is a true
        // background-safe scroll: no activation, z-order change, or cursor move.
        // AppKit では、テキスト領域の親 AXScrollArea の下に縦スクロールバーの
        // ボタンがある。それを押せば、アプリのアクティブ化、重なり順の変更、
        // カーソル移動を伴わず、バックグラウンドでスクロールできる。
        if matches!(direction.as_str(), "up" | "down") {
            if let (Some(index), Some(wid)) = (element_index, window_id) {
                if !delivery_mode.is_foreground() {
                    if let Some(lease) = _mutation_lease.as_ref() {
                        if let Err(refusal_result) = lease
                            .gate_again(
                                wid,
                                pre_focus_ptr,
                                cua_driver_core::background_input::BackgroundAction::AxSemantic,
                            )
                            .await
                        {
                            return refusal_result;
                        }
                    } else {
                        match super::gate_background_window_action(
                            pid,
                            wid,
                            pre_focus_ptr,
                            cua_driver_core::background_input::BackgroundAction::AxSemantic,
                        )
                        .await
                        {
                            Ok(lease) => _mutation_lease = Some(lease),
                            Err(refusal_result) => return refusal_result,
                        }
                    }
                }
                // 【補足】経路 3: scroll_native_text_area() はブロッキングの AX 呼び出しなので
                // spawn_blocking で実行する。戻り値 (delivered, fronted) は「スクロールできたか」と
                // 「前面化したか」。delivered=false（AXTextArea でない等）なら後続のホイール経路へ進む。
                let native_element_guard = element_cache.get_element_retained(pid, wid, index);
                let direction_for_ax = direction.clone();
                let by_for_ax = by.clone();
                let foreground = delivery_mode.is_foreground();
                let ax_result =
                    tokio::task::spawn_blocking(move || -> anyhow::Result<(bool, bool)> {
                        let Some(element_guard) = native_element_guard else {
                            return Ok((false, false));
                        };
                        if foreground {
                            let mut delivered = false;
                            let fronted = crate::input::skylight::with_foreground_assist(
                                pid as libc::pid_t,
                                wid,
                                || {
                                    delivered = unsafe {
                                        scroll_native_text_area(
                                            element_guard.as_ptr() as AXUIElementRef,
                                            &direction_for_ax,
                                            &by_for_ax,
                                            amount,
                                        )
                                    };
                                    std::thread::sleep(std::time::Duration::from_millis(100));
                                    Ok(())
                                },
                            )?;
                            Ok((delivered, fronted))
                        } else {
                            Ok((
                                unsafe {
                                    scroll_native_text_area(
                                        element_guard.as_ptr() as AXUIElementRef,
                                        &direction_for_ax,
                                        &by_for_ax,
                                        amount,
                                    )
                                },
                                false,
                            ))
                        }
                    })
                    .await;
                match ax_result {
                    Ok(Ok((true, fronted))) => {
                        return ToolResult::text(format!(
                        "✅ Scrolled native macOS control {direction} by {by} × {amount} through AX."
                    ))
                    .with_structured(serde_json::json!({
                        "path": if fronted { "ax_fg" } else { "ax" },
                        "verified": false,
                        "effect": "unverifiable"
                    }));
                    }
                    Ok(Ok((false, _))) => {}
                    Ok(Err(error)) => {
                        return ToolResult::error(format!("Native AX scroll failed: {error}"));
                    }
                    Err(error) => {
                        return ToolResult::error(format!("Native AX scroll task failed: {error}"));
                    }
                }
            }
        }

        // ── Targeted wheel path ─────────────────────────────────────────────
        // A target — element (preferred) OR window-local x,y — routes the scroll
        // through a synthesized mouse-wheel event at that screen point, so the
        // renderer's hit-test delivers it to whatever element is under the
        // cursor. This is the ONLY way to scroll a nested overflow:auto region
        // that never takes keyboard focus (the keystroke path below no-ops on
        // it). No user-facing flag: presence of a target IS the switch.
        // 対象を指定したホイール操作。要素（優先）またはウィンドウ内の x、y を
        // 指定すると、その画面上の位置でマウスホイールイベントを合成する。レンダラーは
        // ヒットテストを通じてカーソル直下の要素にイベントを届ける。キーボードフォーカスが
        // 移らない入れ子の overflow:auto 領域をスクロールするにはこの方法しかなく、後述の
        // キー操作では何も起きない。利用者向けのフラグは設けず、対象を指定した時点でこの経路を選ぶ。
        let x_arg = args
            .opt_f64("x")
            .or_else(|| args.opt_i64("x").map(|v| v as f64));
        let y_arg = args
            .opt_f64("y")
            .or_else(|| args.opt_i64("y").map(|v| v as f64));

        // Per-notch step + direction→delta mapping (sign convention lives
        // here; the mouse primitive stays sign-agnostic). macOS: +y reveals
        // content ABOVE, -y reveals BELOW; +x reveals LEFT, -x reveals RIGHT.
        // ホイール1目盛りの移動量と方向ごとの変位の対応。符号規約は
        // ここで扱い、マウスのプリミティブは符号の意味を意識しない。
        // macOS では +y で上、-y で下、+x で左、-x で右の内容が見える。
        let step = if by == "page" {
            WHEEL_STEP_PAGE_PX
        } else {
            WHEEL_STEP_LINE_PX
        };
        let (delta_y, delta_x): (i32, i32) = match direction.as_str() {
            "down" => (-step, 0),
            "up" => (step, 0),
            "right" => (0, -step),
            "left" => (0, step),
            _ => (-step, 0),
        };

        // Resolve a screen-space wheel target, if a target was supplied.
        // 対象が指定されていれば、その画面座標をホイール操作の位置として解決する。
        let wheel_target: Option<WheelTarget> = if let Some(element_ptr) = pre_focus_ptr {
            // Revealing an element is itself an AX mutation. Prove that the
            // cached element still belongs to the exact requested window before
            // AXScrollToVisible for every direction, then keep the lease for the
            // stricter pointer revalidation below.
            // 要素を見える位置までスクロールすること自体が AX の状態変更になる。どの
            // 方向でも AXScrollToVisible の前に、キャッシュの要素が今も指定のウィンドウに属して
            // いることを確認し、後続のより厳密なポインター配送先の再確認までリースを保持する。
            let semantic_gate = if !delivery_mode.is_foreground() {
                if let Some(wid) = window_id {
                    if let Some(lease) = _mutation_lease.as_ref() {
                        lease
                            .gate_again(
                                wid,
                                Some(element_ptr),
                                cua_driver_core::background_input::BackgroundAction::AxSemantic,
                            )
                            .await
                    } else {
                        match super::gate_background_window_action(
                            pid,
                            wid,
                            Some(element_ptr),
                            cua_driver_core::background_input::BackgroundAction::AxSemantic,
                        )
                        .await
                        {
                            Ok(lease) => {
                                _mutation_lease = Some(lease);
                                Ok(())
                            }
                            Err(refusal) => Err(refusal),
                        }
                    }
                } else {
                    Ok(())
                }
            } else {
                Ok(())
            };
            // Element path: wheel at the element's screen-space center. Both AX
            // coordinates and window bounds are logical top-left points, so no
            // Retina scaling is needed here.
            // 要素指定の経路では、要素の画面上の中心でホイールを回す。AX 座標とウィンドウの
            // 境界はどちらも左上原点の論理ポイントなので、Retina 用の倍率変換は不要。
            let wid = window_id;
            let target_task = tokio::task::spawn_blocking(move || {
                // Web content can be present in AX while its frame is below
                // the outer page viewport. Ask the accessibility hierarchy to
                // reveal the target before taking the screen-space center;
                // otherwise the wheel is posted outside the rendered window
                // and nested overflow regions never receive it.
                // Web コンテンツが AX ツリーにあっても、そのフレームが外側のページの
                // 表示領域より下にある場合がある。画面上の中心を求める前に、アクセシビリティ
                // 階層へ対象を表示するよう依頼する。そうしないとホイールイベントが
                // 表示中のウィンドウの外に送られ、入れ子のオーバーフロー領域に届かない。
                after_exact_target_gate(semantic_gate, || unsafe {
                    crate::ax::bindings::perform_action(
                        element_ptr as AXUIElementRef,
                        "AXScrollToVisible",
                    )
                })?;
                std::thread::sleep(std::time::Duration::from_millis(40));
                let center = unsafe { element_screen_center(element_ptr as AXUIElementRef) };
                Ok(center.map(|(cx, cy)| {
                    let win_local = wid
                        .and_then(crate::windows::window_bounds_by_id)
                        .map(|b| (cx - b.x, cy - b.y));
                    WheelTarget {
                        screen_x: cx,
                        screen_y: cy,
                        win_local,
                        wid,
                    }
                }))
            });
            match target_task.await {
                Ok(Ok(target)) => target,
                Ok(Err(refusal)) => return refusal,
                Err(_) => None,
            }
        } else if let (Some(mut cx), Some(mut cy)) = (x_arg, y_arg) {
            // Targeted x,y are window-local screenshot pixels and REQUIRE a
            // window_id to anchor the window→screen conversion (schema contract).
            // Without one, refuse rather than scrolling at screen-absolute coords.
            // 指定する x、y はウィンドウ内のスクリーンショットのピクセル値であり、
            // スキーマの取り決め上、画面座標への変換には基準となる window_id が
            // 必須である。未指定の場合は画面の絶対座標でスクロールせず、操作を拒否する。
            if window_id.is_none() {
                return ToolResult::error(
                    "window_id is required when scrolling by window-local x,y pixels.".to_string(),
                );
            }
            // Pixel path: x,y are window-local screenshot pixels. Mirror the
            // click pixel path — undo any session downscale, then translate
            // through the shared window frame (which refuses a window with no
            // live frame rather than scrolling at screen-absolute coords).
            // ピクセル指定の x、y はウィンドウ内のスクリーンショットのピクセル値。
            // クリックをピクセルで指定した場合と同様に、セッションで適用した
            // 縮小を取り消し、共通のウィンドウフレームで変換する。現在のフレームを
            // 取得できない場合は、画面の絶対座標でスクロールせず操作を拒否する。
            if let Some(ratio) = self.state.resize_registry.ratio(pid, window_id) {
                cx *= ratio;
                cy *= ratio;
            }
            let Some(wid) = window_id else {
                // Unreachable: the None case refused above. Kept explicit so a
                // future edit cannot reintroduce the screen-absolute fallback.
                // 上で None を拒否したので、ここには到達しない。将来の変更で
                // 画面の絶対座標を使う代替処理が復活しないよう、明示的に残す。
                return ToolResult::error(
                    "window_id is required when scrolling by window-local x,y pixels.".to_string(),
                );
            };
            match super::px_frame::resolve_or_refuse(wid).await {
                Ok(frame) => {
                    let (sx, sy, lx, ly) = frame.to_screen(cx, cy);
                    Some(WheelTarget {
                        screen_x: sx,
                        screen_y: sy,
                        win_local: Some((lx, ly)),
                        wid: Some(wid),
                    })
                }
                Err(refusal) => return refusal,
            }
        } else {
            None
        };

        if let Some(target) = wheel_target {
            if !delivery_mode.is_foreground() {
                if let Some(wid) = target.wid {
                    if let (Some((lx, ly)), Some(bounds)) =
                        (target.win_local, crate::windows::window_bounds_by_id(wid))
                    {
                        if lx < 0.0 || ly < 0.0 || lx > bounds.width || ly > bounds.height {
                            return ToolResult::error(format!(
                                "scroll: window-local point ({lx:.1}, {ly:.1}) pt lies outside \
                                 window {wid}'s {:.0}×{:.0} pt frame; background delivery \
                                 refused",
                                bounds.width, bounds.height
                            ));
                        }
                    }
                    // The semantic reveal gate does not authorize pointer
                    // delivery. Revalidate the stricter route immediately
                    // before proceeding to wheel dispatch.
                    // 要素を表示するための AX 操作が許可されても、ポインター入力の配送までは
                    // 許可されない。ホイールイベントを送る直前に、より厳しい配送条件を再確認する。
                    if let Some(lease) = _mutation_lease.as_ref() {
                        if let Err(refusal_result) = lease
                            .gate_again(
                                wid,
                                pre_focus_ptr,
                                cua_driver_core::background_input::BackgroundAction::WindowPointer,
                            )
                            .await
                        {
                            return refusal_result;
                        }
                    } else {
                        match super::gate_background_window_action(
                            pid,
                            wid,
                            pre_focus_ptr,
                            cua_driver_core::background_input::BackgroundAction::WindowPointer,
                        )
                        .await
                        {
                            Ok(lease) => _mutation_lease = Some(lease),
                            Err(refusal_result) => return refusal_result,
                        }
                    }
                }
            }
            let cursor_key = super::cursor_tools::resolve_cursor_key(&args);
            // Pin + glide the agent-cursor overlay to the target for visibility
            // (overlay only — does NOT move the hardware cursor). Mirrors click.
            // 対象が見えるように、エージェントのカーソルオーバーレイを
            // 対象に固定し、滑らかに移動させる。動くのはオーバーレイだけで、
            // 実際のマウスカーソルは動かない。click と同じ動作である。
            if let Some(wid) = target.wid {
                crate::cursor::overlay::send_command(
                    cursor_key.clone(),
                    cursor_overlay::OverlayCommand::PinAbove(wid as u64),
                );
            }
            crate::cursor::overlay::animate_cursor_to(
                cursor_key.clone(),
                target.screen_x,
                target.screen_y,
            )
            .await;
            self.state.cursor_registry.update_position(
                &cursor_key,
                target.screen_x,
                target.screen_y,
            );

            let prior_front = apps::frontmost_pid();
            let snapshot = WindowChangeDetector::snapshot(prior_front);

            let WheelTarget {
                screen_x,
                screen_y,
                win_local,
                wid,
            } = target;
            let amount_ticks = amount;
            let fg = delivery_mode.is_foreground() && wid.is_some();
            let result = focus_guard::with_focus_suppressed(
                Some(pid),
                prior_front,
                "scroll.CGScrollWheel",
                || async move {
                    tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
                        let do_it = move || -> anyhow::Result<()> {
                            crate::input::mouse::scroll_wheel_at_xy(
                                pid,
                                screen_x,
                                screen_y,
                                win_local,
                                wid,
                                delta_y,
                                delta_x,
                                amount_ticks,
                            )
                        };
                        // Foreground rung: brief front → wheel → restore prior frontmost.
                        // フォアグラウンドの経路では対象を一時的に最前面にし、
                        // ホイール操作を行った後、元の最前面のアプリに戻す。
                        match (fg, wid) {
                            (true, Some(w)) => {
                                crate::input::skylight::with_foreground_assist(
                                    pid as libc::pid_t,
                                    w,
                                    do_it,
                                )?;
                                Ok(())
                            }
                            _ => do_it(),
                        }
                    })
                    .await
                },
            )
            .await;

            let changes = super::finish_window_observation(snapshot, &args).await;
            let mode_label = if fg {
                " (delivery_mode:foreground)"
            } else {
                ""
            };
            return match result {
                Ok(Ok(())) => ToolResult::text(format!(
                    "✅ Sent {direction} scroll by {by} × {amount} via pixel wheel at \
                     ({screen_x:.0}, {screen_y:.0}){mode_label} (background CGEvent; not \
                     driver-verified — confirm via screenshot).{}",
                    changes.result_suffix()
                ))
                .with_structured(serde_json::json!({
                    "path": if fg { "cgevent_fg" } else { "cgevent" }, "verified": false, "effect": "unverifiable"
                })),
                Ok(Err(e)) => ToolResult::error(format!("Wheel scroll failed: {e}")),
                Err(e)     => ToolResult::error(format!("Task error: {e}")),
            };
        }

        // ── Keystroke path ──（【補足】経路 5: 対象指定なし）
        // 【補足】by と direction から送るキー名を決める。`パターン | パターン if 条件` の
        // ガード（if）は `|` で並べた両方のパターンに掛かる。by=page なら PageDown/PageUp、
        // それ以外は矢印キー。左右は by に関係なく矢印キー。
        let key = match (by.as_str(), direction.as_str()) {
            ("page", "down") | (_, "down") if by == "page" => "pagedown",
            ("page", "up") | (_, "up") if by == "page" => "pageup",
            ("line", "down") | (_, "down") => "down",
            ("line", "up") | (_, "up") => "up",
            (_, "left") => "left",
            (_, "right") => "right",
            _ => "down",
        };
        let key = key.to_owned();

        if !delivery_mode.is_foreground() {
            if let Some(wid) = window_id {
                if let Some(lease) = _mutation_lease.as_ref() {
                    if let Err(refusal_result) = lease
                        .gate_again(
                            wid,
                            pre_focus_ptr,
                            cua_driver_core::background_input::BackgroundAction::GenericKey,
                        )
                        .await
                    {
                        return refusal_result;
                    }
                } else {
                    match super::gate_background_window_action(
                        pid,
                        wid,
                        pre_focus_ptr,
                        cua_driver_core::background_input::BackgroundAction::GenericKey,
                    )
                    .await
                    {
                        Ok(lease) => _mutation_lease = Some(lease),
                        Err(refusal_result) => return refusal_result,
                    }
                }
            }
        }

        // ── Focus-suppression wrap (Swift WindowChangeDetector + FocusGuard) ──
        // Scroll keystrokes (PageDown / arrow) into search-box autocomplete
        // can spawn floating helper windows; rare but real. Wrap for parity
        // with the other action tools.
        //
        // The AX focus_element() pre-write also runs inside the closure so
        // any reflex activations it triggers are caught by both the wildcard
        // snapshot suppressor and the targeted FocusGuard lease.
        // フォーカス変化の抑制（Swift の WindowChangeDetector と FocusGuard）。検索欄の
        // 入力候補にスクロール用のキー（PageDown や矢印）を送ると、まれにフローティングの
        // 補助ウィンドウが開く。他の操作ツールと挙動をそろえるため、全体を抑制処理で囲む。
        //
        // AX の focus_element() による事前の書き込みもクロージャー内で行う。
        // これをきっかけとしたアクティブ化は、対象を限定しないスナップショットで
        // の抑制と対象別の FocusGuard リースの両方で捉える。
        let prior_front = apps::frontmost_pid();
        let snapshot = WindowChangeDetector::snapshot(prior_front);

        let result = focus_guard::with_focus_suppressed(
            Some(pid),
            prior_front,
            "scroll.CGEvent",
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
                    for _ in 0..amount {
                        crate::input::keyboard::press_key(pid, &key, &[])?;
                        std::thread::sleep(std::time::Duration::from_millis(50));
                    }
                    Ok::<(), anyhow::Error>(())
                })
                .await
            },
        )
        .await;

        let changes = super::finish_window_observation(snapshot, &args).await;

        match result {
            Ok(Ok(())) => ToolResult::text(format!(
                "✅ Sent {direction} scroll by {by} × {amount} via keystroke \
                 (background; not driver-verified — confirm via screenshot).{}",
                changes.result_suffix()
            ))
            .with_structured(serde_json::json!({ "path": "key_events", "verified": false })),
            Ok(Err(e)) => ToolResult::error(format!("Scroll failed: {e}")),
            Err(e) => ToolResult::error(format!("Task error: {e}")),
        }
    }
}

// 【補足】Electron 用経路でバックグラウンドのスクロールを実行できないときの共通エラー。
// structured の sent=false で「何も送っていない（再試行しても二重送信にならない）」ことを示す。
fn reveal_unavailable(reason: &str) -> ToolResult {
    ToolResult::error(format!("Background native scroll refused: {reason}")).with_structured(
        serde_json::json!({
            "code": "background_unavailable", "sent": false, "effect": "refused"
        }),
    )
}

// 【補足】Electron アプリをバックグラウンドのままスクロールする経路。手順:
//   1. 対象ウィンドウの境界を取得（取れなければ拒否）。
//   2. 要素指定がなければ x,y（なければウィンドウ中心）を画面座標に変換して基準点にする。
//   3. by/amount からおおよその移動距離（ピクセル）を計算する。
//   4. reveal_scroll::prepare() で「現在表示範囲の外にあるコンテンツ」を探し、AX で表示させる対象を選ぶ。
//   5. 送信直前に exact-target 判定（decide_background_input）をやり直し、許可されたら dispatch する。
// 結果はホイール 1 回分ではなく「表示要求 1 回」なので、効果は未検証として返す。
async fn electron_reveal_scroll(
    state: &ToolState,
    pid: i32,
    window_id: Option<u32>,
    element: Option<crate::ax::cache::RetainedElement>,
    args: &Value,
) -> ToolResult {
    use cua_driver_core::tool_args::ArgsExt;
    let Some(wid) = window_id else {
        return reveal_unavailable("an exact window_id is required.");
    };
    let Some(bounds) = crate::windows::window_bounds_by_id(wid) else {
        return reveal_unavailable("the requested window has no live frame.");
    };
    let point = if element.is_none() {
        if let (Some(x), Some(y)) = (args.opt_f64("x"), args.opt_f64("y")) {
            let ratio = state.resize_registry.ratio(pid, Some(wid)).unwrap_or(1.0);
            let frame = match super::px_frame::resolve_or_refuse(wid).await {
                Ok(frame) => frame,
                Err(mut refusal) => {
                    refusal
                        .structured_content
                        .get_or_insert_with(|| serde_json::json!({}))["sent"] = false.into();
                    return refusal;
                }
            };
            let (sx, sy, _, _) = frame.to_screen(x * ratio, y * ratio);
            (sx, sy)
        } else {
            (
                bounds.x + bounds.width / 2.0,
                bounds.y + bounds.height / 2.0,
            )
        }
    } else {
        (0.0, 0.0)
    };
    let window = [bounds.x, bounds.y, bounds.width, bounds.height];
    let direction = args.str_or("direction", "down");
    let step = if args.str_or("by", "line") == "page" {
        WHEEL_STEP_PAGE_PX
    } else {
        WHEEL_STEP_LINE_PX
    };
    let distance = step as f64 * args.u64_or("amount", 3).clamp(1, 50) as f64;
    let lease = super::acquire_background_mutation(pid).await;
    let direction_for_read = direction.clone();
    let prepared = tokio::task::spawn_blocking(move || unsafe {
        crate::ax::reveal_scroll::prepare(
            pid,
            wid,
            element.as_ref().map(|held| held.as_ptr()),
            point,
            window,
            &direction_for_read,
            distance,
        )
    })
    .await;
    let target = match prepared {
        Ok(Some(target)) => target,
        Ok(None) => return reveal_unavailable("no safe content past the selected container's edge was found; observe the window before choosing another action."),
        Err(error) => return reveal_unavailable(&format!("native target selection failed: {error}")),
    };
    let role = target.container_role.clone();
    let result = tokio::task::spawn_blocking(move || {
        use cua_driver_core::background_input::{
            decide_background_input, BackgroundAction, BackgroundInputDecision, ExactWindowTarget,
        };
        // Keep both the native reference and lease in the worker if its async
        // caller is cancelled during the exact-target reads or dispatch.
        // 配送先の厳密な確認または送信の途中で非同期の呼び出し元が
        // キャンセルされても、ネイティブ参照とリースの両方をワーカー側で保持する。
        let _lease = lease;
        let facts =
            crate::ax::exact_target::gather_background_facts(pid, wid, Some(target.element_ptr()));
        if let BackgroundInputDecision::Refuse(refusal) = decide_background_input(
            ExactWindowTarget {
                pid,
                window_id: wid,
            },
            &facts,
            BackgroundAction::AxSemantic,
        ) {
            let mut result = super::background_refusal_result(pid, wid, &refusal);
            result
                .structured_content
                .get_or_insert_with(|| serde_json::json!({}))["sent"] = false.into();
            return Err(result);
        }
        unsafe { target.dispatch(pid, wid) }.map_err(reveal_unavailable)
    })
    .await;
    match result {
        Ok(Ok(status)) => {
            let warning = if status == kAXErrorSuccess {
                "Effect is not verified; observe before another action.".to_owned()
            } else {
                format!("AX returned {status}; delivery is uncertain. Observe before another action; this request was not replayed.")
            };
            ToolResult::text(format!(
                "Sent one native {direction} scroll request for {role}. {warning}"
            ))
            .with_structured(serde_json::json!({
                "path": "ax", "sent": true, "verified": false,
                "effect": "unverifiable", "ax_status": status,
                "warning": warning
            }))
        }
        Ok(Err(refusal)) => refusal,
        Err(error) => ToolResult::error(format!(
            "Native scroll task interrupted: {error}. Delivery is uncertain; observe before another action."
        ))
        .with_structured(serde_json::json!({
            "path": "ax", "sent": true, "verified": false, "effect": "unverifiable"
        })),
    }
}

// 【補足】ネイティブ AppKit のテキスト領域（AXTextArea）を、親の AXScrollArea 配下にある
// スクロールバーのボタン（AXButton）を押すことでスクロールする。手順:
//   1. 要素が AXTextArea で、親が AXScrollArea であることを確認（違えば false を返し他経路へ）。
//   2. 子孫を最大深さ 4 まで探索し、ボタンを最大 4 個集める。
//   3. 【推測】ボタンの並びは [行下, 行上, ページ下, ページ上] を想定し、by=page かつ 4 個あれば
//      後半 2 個を使う。up なら +1 した位置のボタンを選ぶ。
//   4. amount 回 AXPress する（失敗したら中断）。
// CFRelease は Core Foundation オブジェクトの参照カウントを手動で減らす処理（Rust の所有権管理外のため）。
unsafe fn scroll_native_text_area(
    element: AXUIElementRef,
    direction: &str,
    by: &str,
    amount: usize,
) -> bool {
    if copy_string_attr(element, "AXRole").as_deref() != Some("AXTextArea") {
        return false;
    }
    let Some(scroll_area) = copy_element_attr(element, "AXParent") else {
        return false;
    };
    if copy_string_attr(scroll_area, "AXRole").as_deref() != Some("AXScrollArea") {
        CFRelease(scroll_area as CFTypeRef);
        return false;
    }
    let mut buttons = Vec::new();
    collect_ax_buttons(scroll_area, 0, &mut buttons);
    CFRelease(scroll_area as CFTypeRef);
    if buttons.is_empty() {
        return false;
    }

    let reverse = direction == "up";
    let base = if by == "page" && buttons.len() >= 4 {
        2
    } else {
        0
    };
    let index = base + usize::from(reverse);
    let mut delivered = false;
    if let Some(target) = buttons.get(index).copied() {
        for _ in 0..amount.max(1) {
            if perform_action(target, "AXPress") != kAXErrorSuccess {
                break;
            }
            delivered = true;
            std::thread::sleep(std::time::Duration::from_millis(30));
        }
    }
    for button in buttons {
        CFRelease(button as CFTypeRef);
    }
    delivered
}

// 【補足】AX ツリーを再帰的にたどって AXButton を集める。集めたボタンは呼び出し側で
// CFRelease するため保持し、それ以外の子要素はここで解放する。深さと個数に上限を設け、
// 大きなツリーでの探索コストを抑えている。
unsafe fn collect_ax_buttons(
    element: AXUIElementRef,
    depth: usize,
    buttons: &mut Vec<AXUIElementRef>,
) {
    if depth >= 4 || buttons.len() >= 4 {
        return;
    }
    for child in copy_children(element) {
        if buttons.len() >= 4 {
            CFRelease(child as CFTypeRef);
        } else if copy_string_attr(child, "AXRole").as_deref() == Some("AXButton") {
            buttons.push(child);
        } else {
            collect_ax_buttons(child, depth + 1, buttons);
            CFRelease(child as CFTypeRef);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cua_driver_core::background_input::{
        decide_background_input, BackgroundAction, BackgroundInputDecision, BackgroundTargetFacts,
        ElementAncestry, ExactWindowTarget, WindowServerOwnership,
    };
    use std::sync::atomic::{AtomicBool, Ordering};

    // 【補足】要素が対象ウィンドウ外（OutsideTargetWindow）にある事実を与えると判定が拒否になり、
    // after_exact_target_gate() が action（本番では AXScrollToVisible）を実行しないことを検証する。
    // AtomicBool で「action が呼ばれたか」を記録するのがモックの役割。拒否されたのに AX の状態変更が
    // 走ると、別ウィンドウの内容を勝手にスクロールしてしまうため、この保証が重要。
    #[test]
    fn exact_target_refusal_prevents_ax_reveal() {
        let action_ran = AtomicBool::new(false);
        let target = ExactWindowTarget {
            pid: 42,
            window_id: 7,
        };
        let facts = BackgroundTargetFacts {
            window_server: WindowServerOwnership::SamePid,
            ax_window_present: true,
            target_minimized: Some(false),
            app_hidden: Some(false),
            competing_keyboard_destinations: 0,
            keyboard_focus_matches_target: false,
            element: ElementAncestry::OutsideTargetWindow,
        };
        let refusal = match decide_background_input(target, &facts, BackgroundAction::AxSemantic) {
            BackgroundInputDecision::Refuse(refusal) => Err(
                super::super::background_refusal_result(target.pid, target.window_id, &refusal),
            ),
            BackgroundInputDecision::Execute { .. } => panic!("exact-target facts must refuse"),
        };

        let result = after_exact_target_gate(refusal, || {
            action_ran.store(true, Ordering::SeqCst);
        });

        assert!(result.is_err());
        assert!(!action_ran.load(Ordering::SeqCst));
    }
}
