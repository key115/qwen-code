//! MCP tool implementations for macOS.
//!
//! macOS 用の MCP ツールの実装。

// 【補足】このファイルの役割（tools モジュールの入口）:
// - 各ツール実装のサブモジュール宣言（click.rs, press_key.rs, paste.rs など 1 ファイル 1 ツールが基本）
// - 全ツール共通の共有状態 ToolState（要素キャッシュ・カーソル・ズーム/縮小倍率・設定・CDP 接続など）
// - 複数ツールで共有するヘルパー: バックグラウンド入力の可否判定（gate_background_window_action）、
//   座標指定でのフォーカス（focus_by_pixel）、設定ファイルの読み書き、座標変換など
// - register_all: 全ツールを ToolRegistry に登録する関数。platform-macos/src/lib.rs から呼ばれ、
//   MCP サーバー（cua-driver の cli.rs 等）がそのレジストリを使ってツール呼び出しを振り分ける。
// Rust の `mod xxx;` は同じディレクトリの xxx.rs を子モジュールとして取り込む宣言（Java のパッケージ宣言とは逆向き）。
// `pub(crate)` はクレート内だけに公開する可視性指定。
mod bring_to_front;
mod click;
mod clipboard;
mod double_click;
mod drag;
mod get_window_state;
mod hotkey;
mod invoke_menu;
mod kill_app;
mod launch_app;
mod list_apps;
mod list_windows;
mod paste;
mod pasteboard;
mod press_key;
mod right_click;
mod scroll;
pub(crate) mod select_text;
mod set_value;
mod set_window_frame;
mod type_text;
// `screenshot` / `screenshot_compat` modules removed in PR #1692 —
// `get_window_state` capture_mode:"vision" is the canonical screenshot
// path. The capture functions they wrapped (ScreenCaptureKit, CGWindow,
// etc.) live elsewhere under CuaDriverCore::Capture and are reached
// through GetWindowStateTool.
// screenshot と screenshot_compat のモジュールは PR #1692 で削除された。
// スクリーンショットの標準の取得方法は、get_window_state の capture_mode に "vision" を指定すること。
// 両モジュールが包んでいた ScreenCaptureKit や CGWindow などのキャプチャ
// 関数は CuaDriverCore::Capture 側にあり、GetWindowStateTool から呼び出す。
mod check_permissions;
mod cursor_tools;
mod get_accessibility_tree;
mod get_config;
mod get_cursor_position;
mod get_desktop_state;
pub(crate) mod get_screen_size;
mod health_report;
mod move_cursor;
mod page;
mod perform_secondary_action;
pub(crate) mod px_frame;
mod set_config;
mod type_text_chars;
mod zoom;

use cua_driver_core::{
    tool::{Tool, ToolRegistry},
    window_target::{PidOnlyWindowTargetGuard, WindowTargetCandidate, WindowTargetCandidates},
};
use std::collections::HashMap;
use std::sync::Arc;

use crate::{
    ax::{cache::ElementCache, revision::MacObservationRevisions},
    cursor::state::CursorRegistry,
};

// 【補足】pid だけ指定された（window_id なし）ツール呼び出しのために、その pid が持つウィンドウ候補一覧を作る。
// PidOnlyWindowTargetGuard（cua_driver_core::window_target）がこの候補を使い、ウィンドウが 1 つなら補完し、
// 複数あれば「曖昧」として呼び出しを拒否する（誤ったウィンドウへの操作を防ぐ）。
fn pid_window_target_candidates(pid: i64) -> Vec<WindowTargetCandidate> {
    let Ok(pid) = i32::try_from(pid) else {
        return Vec::new();
    };
    window_target_candidates_for_pid(crate::windows::all_windows(), pid)
}

fn window_target_candidates_for_pid(
    windows: impl IntoIterator<Item = crate::windows::WindowInfo>,
    pid: i32,
) -> Vec<WindowTargetCandidate> {
    windows
        .into_iter()
        .filter(|window| window.pid == pid)
        .map(|window| WindowTargetCandidate {
            window_id: u64::from(window.window_id),
            title: window.title,
            app_name: Some(window.app_name),
            is_on_screen: window.is_on_screen,
        })
        .collect()
}

#[cfg(test)]
mod pid_window_target_tests {
    // 【補足】同じ pid のウィンドウが複数ある場合に、候補が曖昧（Ambiguous）と判定され、
    // 別 pid（99）のウィンドウは候補に含まれないことを検証する。
    use super::*;
    use cua_driver_core::window_target::{resolve_pid_window_target, PidWindowTargetResolution};

    fn window(window_id: u32, pid: i32) -> crate::windows::WindowInfo {
        crate::windows::WindowInfo {
            window_id,
            pid,
            app_name: "Editor".into(),
            title: format!("Document {window_id}"),
            bounds: crate::windows::WindowBounds {
                x: 0.0,
                y: 0.0,
                width: 640.0,
                height: 480.0,
            },
            layer: 0,
            z_index: 1,
            is_on_screen: true,
            current_space_id: None,
            on_current_space: None,
            space_ids: None,
        }
    }

    #[test]
    fn same_pid_sibling_windows_are_ambiguous() {
        let candidates =
            window_target_candidates_for_pid([window(7, 42), window(8, 42), window(9, 99)], 42);
        assert!(matches!(
            resolve_pid_window_target(candidates),
            PidWindowTargetResolution::Ambiguous(windows)
                if windows.iter().map(|window| window.window_id).collect::<Vec<_>>() == [7, 8]
        ));
    }
}

#[cfg(test)]
mod background_input_regression_tests;

// 【補足】ツールを PidOnlyWindowTargetGuard で包んで登録用の Box<dyn Tool>（トレイトオブジェクト。
// Java のインターフェース型変数に近い）にする。入力系ツール（click, type_text, press_key 等）に適用される。
fn pid_window_guarded<T: Tool + 'static>(
    tool: T,
    candidates: &WindowTargetCandidates,
) -> Box<dyn Tool> {
    Box::new(PidOnlyWindowTargetGuard::new(
        Box::new(tool),
        candidates.clone(),
    ))
}

pub use check_permissions::{
    request_from_launchservices_host as request_permissions_from_launchservices_host,
    PERMISSIONS_HOST_REQUEST_ARG,
};

/// Per-process zoom context — stores the padded crop origin and resize scale
/// from the most recent `zoom` call, so `click(from_zoom=true)` can translate
/// zoom-image pixel coordinates back to full-window coordinates.
///
/// プロセスごとのズーム情報。
/// 直近の zoom で余白を含めて切り抜いた領域の原点とリサイズ倍率を記録し、
/// click(from_zoom=true) でズーム画像内のピクセルをウィンドウ全体の座標に戻せるようにする。
#[derive(Clone, Copy, Debug)]
pub struct ZoomContext {
    /// Padded crop X origin in full-window pixel space.
    ///
    /// 余白を含めた切り抜き領域の原点 X。
    /// ウィンドウ全体のピクセル座標で表す。
    pub origin_x: f64,
    /// Padded crop Y origin in full-window pixel space.
    ///
    /// 余白を含めた切り抜き領域の原点 Y。
    /// ウィンドウ全体のピクセル座標で表す。
    pub origin_y: f64,
    /// Inverse resize scale: `cw / out_w` (1.0 = no downscale).
    ///
    /// リサイズ倍率の逆数（cw / out_w）。
    /// 1.0 は縮小なし。
    pub scale_inv: f64,
}

impl ZoomContext {
    /// Translate a zoom-image coordinate `(px, py)` to full-window pixel coordinates.
    ///
    /// ズーム画像内の (px, py) をウィンドウ全体のピクセル座標に戻す。
    pub fn zoom_to_window(&self, px: f64, py: f64) -> (f64, f64) {
        (
            self.origin_x + px * self.scale_inv,
            self.origin_y + py * self.scale_inv,
        )
    }
}

/// Input delivery modality — the agent-selected rung of the best-effort-background
/// ladder, passed per call (never a stored/config setting).
///
/// - `Background` (default): post synthetic input to the pid without fronting.
/// - `Foreground`: briefly front the target window, act, then restore the prior
///   frontmost (see [`crate::input::skylight::with_foreground_assist`]). The
///   agent's vision-driven last resort — and the only way `click` reaches a
///   foreground rung. Orthogonal to addressing (`element_index` vs `x/y`, which
///   selects AX vs pixel).
///
/// 入力を届ける方法。
/// できる限りバックグラウンドで操作するため、エージェントが呼び出しごとに方法を指定する。
/// 設定として保存する値ではない。
///
/// - Background が既定。
///   ウィンドウを手前に出さず、指定 PID に合成入力を送る。
/// - Foreground は対象ウィンドウを一時的に最前面にして
///   操作し、その後、直前まで最前面にあったウィンドウに戻す。
///   with_foreground_assist を参照。
///   これは画面を確認したエージェントが使う最後の手段で、click が前面で動作する唯一の方法。
///   要素の指定方法とは別で、element_index と x/y のどちらを
///   使うかによって AX 指定かピクセル指定かが決まる。
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum DeliveryMode {
    #[default]
    Background,
    Foreground,
}

impl DeliveryMode {
    /// Parse the per-call `delivery_mode` argument. Anything other than an
    /// explicit case-insensitive `"foreground"` resolves to `Background` — the
    /// correct default, so an omitted/garbage value never silently fronts.
    ///
    /// 呼び出しごとの delivery_mode を解釈する。
    /// 大文字・小文字を区別せず "foreground" と明示されたときだけ前面に出し、それ以外は Background にする。
    /// 省略や不正な値でウィンドウが勝手に前面に出ることを防ぐ。
    pub fn parse(arg: Option<&str>) -> Self {
        match arg {
            Some(s) if s.eq_ignore_ascii_case("foreground") => Self::Foreground,
            _ => Self::Background,
        }
    }

    pub fn is_foreground(self) -> bool {
        matches!(self, Self::Foreground)
    }
}

/// Convert a pure background-input refusal into the structured refusal result
/// shape shared by exact-target tools: `code`, `effect: "refused"`, the
/// requested target, and the safe next route when one exists. No actuator ran.
///
/// バックグラウンド入力が実行前の判定で拒否された場合、対象を厳密に指定するツール共通の形式に変換する。
/// 拒否コード code、effect の値 "refused"、要求された対象、利用可能であれば次に取れる安全な方法を返す。
/// この時点では入力操作は実行されていない。
pub(crate) fn background_refusal_result(
    pid: i32,
    window_id: u32,
    refusal: &cua_driver_core::background_input::BackgroundRefusal,
) -> cua_driver_core::protocol::ToolResult {
    let mut structured = serde_json::json!({
        "code": refusal.code,
        "effect": "refused",
        "pid": pid,
        "window_id": window_id,
        "reason": refusal.reason,
    });
    if let Some(advice) = refusal.advice {
        structured["escalation"] = serde_json::json!({
            "recommended": advice,
            "reason": refusal.reason,
        });
    }
    cua_driver_core::protocol::ToolResult::error(format!(
        "Background input refused ({}): {}",
        refusal.code, refusal.reason
    ))
    .with_structured(structured)
}

// 【補足】AX アクション（AXPress 等）が成功以外のステータスを返したときの共通結果。
// AX のエラーは「届かなかった」とは限らない（アプリが処理したが応答が遅れた等）ため、エラー扱いにはせず
// sent=true・effect=unverifiable とし、同じ操作を自動で再送しない。再送すると二重クリック等の副作用が起き得るため、
// 「次の操作の前に状態を観測せよ」という警告を付けて呼び出し元（AI エージェント）に判断を委ねる。
pub(super) fn ax_action_unconfirmed(
    action: &str,
    index: Option<usize>,
    status: crate::ax::bindings::AXError,
) -> cua_driver_core::protocol::ToolResult {
    let warning = format!(
        "{action} returned {status}; delivery is uncertain. Observe before another action; this request was not replayed."
    );
    let target = index.map_or_else(
        || "the hit-tested element".to_owned(),
        |i| format!("element [{i}]"),
    );
    cua_driver_core::protocol::ToolResult::text(format!("Sent {action} to {target}. {warning}"))
        .with_structured(serde_json::json!({
            "path": "ax", "delivery_mode": "background", "sent": true, "verified": false,
            "effect": "unverifiable", "ax_status": status, "warning": warning
        }))
}

#[cfg(test)]
mod ax_dispatch_tests {
    // 【補足】click / double_click / right_click の AX エラー結果が、公開用の実行記録に変換しても
    // エラーにならず effect=unverifiable・証拠なし・配送モード background のまま保たれることを検証する。
    #[test]
    fn ax_errors_remain_unconfirmed_through_the_public_action_projection() {
        use cua_driver_core::action_record::{ActionEffect, ActionExecutionRecord};

        for (tool, action) in [
            ("click", "AXPress"),
            ("double_click", "AXOpen"),
            ("right_click", "AXShowMenu"),
        ] {
            let result = super::ax_action_unconfirmed(action, None, -25202);
            assert_ne!(result.is_error, Some(true));
            let structured = result.structured_content.unwrap();
            assert_eq!(structured["sent"], true);
            assert!(structured["warning"].as_str().unwrap().contains("Observe"));
            let record = ActionExecutionRecord::from_legacy(
                tool,
                &serde_json::json!({"pid": 101, "window_id": 501, "delivery_mode": "foreground"}),
                &structured,
            )
            .unwrap();
            assert_eq!(record.effect, ActionEffect::Unverifiable);
            assert!(record.evidence.is_empty());
            let public = record.public_result().unwrap();
            public.validate_invariants().unwrap();
            let public = serde_json::to_value(public).unwrap();
            assert_eq!(public["effect"], "unverifiable");
            assert_eq!(public["delivery"]["mode"], "background");
        }
    }
}

/// Exclusive per-process ownership of one background mutation. Callers must
/// keep this value alive through actuator dispatch, focus restoration, and
/// target-bound verification.
///
/// バックグラウンドで状態を変える操作一つを、プロセス単位で排他制御する。
/// 呼び出し元は操作の送信、フォーカスの復元、指定対象での結果確認が終わるまでこの値を保持する。
pub(crate) struct BackgroundMutationLease {
    pid: i32,
    _guard: tokio::sync::OwnedMutexGuard<()>,
}

impl BackgroundMutationLease {
    /// Revalidate another actuator class while retaining the same per-PID
    /// lease. This supports explicit ladders without deadlocking by attempting
    /// to reacquire the coordinator recursively.
    ///
    /// 同じ PID の排他的な利用権を保持したまま、別種の操作が可能かを再判定する。
    /// 段階を踏んで明示的に操作方法を切り替えるとき、
    /// 同じ制御用ロックを再帰的に取得してデッドロックすることを防ぐ。
    pub(crate) async fn gate_again(
        &self,
        window_id: u32,
        element_ptr: Option<usize>,
        action: cua_driver_core::background_input::BackgroundAction,
    ) -> Result<(), cua_driver_core::protocol::ToolResult> {
        decide_background_window_action(self.pid, window_id, element_ptr, action).await
    }
}

// 【補足】最新の対象情報（ウィンドウの存在・最小化/非表示・フォーカス・要素の所属など）を AX から集め、
// コアの純粋関数 decide_background_input に「実行してよいか」を判定させる。拒否なら構造化された拒否結果を返す。
async fn decide_background_window_action(
    pid: i32,
    window_id: u32,
    element_ptr: Option<usize>,
    action: cua_driver_core::background_input::BackgroundAction,
) -> Result<(), cua_driver_core::protocol::ToolResult> {
    use cua_driver_core::background_input::{
        decide_background_input, BackgroundInputDecision, ExactWindowTarget,
    };
    let facts = match tokio::task::spawn_blocking(move || {
        crate::ax::exact_target::gather_background_facts(pid, window_id, element_ptr)
    })
    .await
    {
        Ok(facts) => facts,
        Err(error) => {
            return Err(cua_driver_core::protocol::ToolResult::error(format!(
                "Could not gather exact-target facts for pid {pid} window {window_id}: {error}"
            )));
        }
    };
    match decide_background_input(ExactWindowTarget { pid, window_id }, &facts, action) {
        BackgroundInputDecision::Execute { .. } => Ok(()),
        BackgroundInputDecision::Refuse(refusal) => {
            Err(background_refusal_result(pid, window_id, &refusal))
        }
    }
}

/// Acquire the per-PID mutation coordinator, gather fresh exact-target facts,
/// and ask the pure core for one background decision. `element_ptr` must stay
/// retained by the caller until the returned lease is dropped.
///
/// PID 単位の排他制御を取得し、指定対象の最新情報を集め、コアの
/// 副作用のない判定処理にバックグラウンド操作の可否を問い合わせる。
/// 返された利用権を手放すまで、element_ptr の参照は呼び出し元で保持する。
pub(crate) async fn gate_background_window_action(
    pid: i32,
    window_id: u32,
    element_ptr: Option<usize>,
    action: cua_driver_core::background_input::BackgroundAction,
) -> Result<BackgroundMutationLease, cua_driver_core::protocol::ToolResult> {
    let lease = acquire_background_mutation(pid).await;
    lease.gate_again(window_id, element_ptr, action).await?;
    Ok(lease)
}

pub(crate) async fn acquire_background_mutation(pid: i32) -> BackgroundMutationLease {
    BackgroundMutationLease {
        pid,
        _guard: crate::background_mutation::acquire(pid).await,
    }
}

/// Collect immediately available window changes. Bounded settling belongs to observations.
///
/// その時点で取得できるウィンドウの変化を集める。
/// 変化が落ち着くまで期限付きで待つ処理は観測側で行う。
pub(crate) async fn finish_window_observation(
    snapshot: crate::window_change_detector::Snapshot,
    args: &serde_json::Value,
) -> crate::window_change_detector::Changes {
    if args
        .get("_skip_window_change_detection")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
    {
        drop(snapshot);
        crate::window_change_detector::Changes::no_change()
    } else {
        snapshot.detect_async().await
    }
}

#[cfg(test)]
mod interactive_observation_tests {
    // 【補足】_skip_window_change_detection=true の場合、ポーリングせずに即「変化なし」で終わることを検証する。
    use super::*;

    #[tokio::test]
    async fn embedded_interactive_input_can_finish_without_polling() {
        let snapshot = crate::window_change_detector::WindowChangeDetector::snapshot(None);
        let changes = finish_window_observation(
            snapshot,
            &serde_json::json!({"_skip_window_change_detection": true}),
        )
        .await;
        assert!(!changes.needs_restore());
    }
}

/// px-focus for the keyboard family (type_text / press_key / hotkey): focus the
/// element at (x,y) before a keystroke — the *element px action* form of a
/// keyboard tool. Prefer non-destructive AX focus so an existing selection is
/// retained; the foreground rung falls back to a real pixel click when needed.
/// Reuses ClickTool's exact coordinate translation and delivery mode.
/// `Ok(())` on success; `Err(ToolResult)` short-circuits the caller.
///
/// type_text、press_key、hotkey でピクセル位置を指定した場合、
/// キーを送る前に (x,y) にある要素へフォーカスを合わせる。
/// 選択範囲を維持できる AX のフォーカス操作を優先し、明示的に
/// 前面操作を選んだ場合は必要に応じて実際のクリックに切り替える。
/// 座標変換と入力の届け方は ClickTool と共通。
/// 成功時は Ok(())、失敗時は Err(ToolResult) で呼び出し元の処理を打ち切る。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn focus_by_pixel(
    state: &Arc<ToolState>,
    pid: i32,
    window_id: Option<u32>,
    x: f64,
    y: f64,
    foreground: bool,
    session: Option<String>,
    session_id: Option<String>,
    from_zoom: bool,
    mutation_lease: Option<&BackgroundMutationLease>,
) -> Result<(), cua_driver_core::protocol::ToolResult> {
    use cua_driver_core::tool::Tool;
    let mut click_args = serde_json::json!({
        "pid": pid, "x": x, "y": y,
        "delivery_mode": "background",
        "action": "focus",
    });
    if let Some(wid) = window_id {
        click_args["window_id"] = serde_json::json!(wid);
        if let Some(lease) = mutation_lease {
            lease
                .gate_again(
                    wid,
                    None,
                    cua_driver_core::background_input::BackgroundAction::WindowPointer,
                )
                .await?;
        }
    }
    if let Some(ref s) = session {
        click_args["session"] = serde_json::json!(s);
    }
    if let Some(ref s) = session_id {
        click_args["_session_id"] = serde_json::json!(s);
    }
    if from_zoom {
        click_args["from_zoom"] = serde_json::json!(true);
    }
    let click_tool = click::ClickTool::new(state.clone());
    let click = click_tool.invoke(click_args);
    let focus = if let Some(lease) = mutation_lease {
        crate::background_mutation::with_held_lease(lease.pid, click).await
    } else {
        click.await
    };
    if focus.is_error != Some(true) {
        // AXFocused is non-destructive: unlike a second real click, it keeps a
        // Cmd+A selection intact before a follow-up type_text or Cmd+V.
        // AXFocused なら、Cmd+A で作った選択範囲を保ったまま、続けて type_text や Cmd+V を実行できる。
        // もう一度実際にクリックすると選択が解除され得る。
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        // A background focus-click is `effect:"unverifiable"` by construction:
        // it cannot prove the renderer moved its first responder. Returning on
        // "it didn't error" therefore skipped the real-click fallback below
        // whenever the click was a silent no-op — advancing on transport
        // success alone, which is exactly what the ladder forbids. Confirm the
        // focus actually moved before claiming this rung worked.
        // バックグラウンドでフォーカスを合わせるクリックの結果は、仕組み上 effect が "unverifiable" になる。
        // レンダラーが入力を最初に受け取る要素を切り替えたか、送信だけでは確認できない。
        // 以前は送信エラーがなければ成功として戻り、クリックに効果がなくても次の実クリックを省略していた。
        // この段階で成功と判断する前に、フォーカスが実際に移ったことを確認する。
        if !foreground || pixel_focus_landed(pid, window_id, x, y).await {
            return Ok(());
        }
    } else if !foreground {
        return Err(cua_driver_core::protocol::ToolResult::error(format!(
            "focus pixel-click at ({x:.0},{y:.0}) failed."
        )));
    }

    // Some renderer surfaces do not expose a usable AX focus action. The
    // explicit foreground rung retains its real-click fallback for them.
    // レンダラーによっては AX で使えるフォーカス操作を公開していない。
    // 明示的に前面操作を選んだ場合には、そうした対象に実際のクリックを使えるようにする。
    let mut click_args = serde_json::json!({
        "pid": pid, "x": x, "y": y,
        "delivery_mode": "foreground",
        "action": "press",
    });
    if let Some(wid) = window_id {
        click_args["window_id"] = serde_json::json!(wid);
    }
    if let Some(ref s) = session {
        click_args["session"] = serde_json::json!(s);
    }
    if let Some(ref s) = session_id {
        click_args["_session_id"] = serde_json::json!(s);
    }
    if from_zoom {
        click_args["from_zoom"] = serde_json::json!(true);
    }
    let focus = click::ClickTool::new(state.clone())
        .invoke(click_args)
        .await;
    if focus.is_error == Some(true) {
        return Err(cua_driver_core::protocol::ToolResult::error(format!(
            "focus pixel-click at ({x:.0},{y:.0}) failed."
        )));
    }
    // Brief settle so the renderer registers focus before the keystrokes.
    // キーを送る前に、レンダラーがフォーカスの変更を反映するまで少し待つ。
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    Ok(())
}

/// Confirm that a focus pixel-click actually moved the application's focused
/// element onto the clicked point.
///
/// The background focus-click reports `effect:"unverifiable"`, so this is the
/// read-back that lets [`focus_by_pixel`] decide whether the cheap rung worked
/// or the real-click fallback is still required. It reuses the same
/// window-local-pixels → screen translation the click itself used, so the
/// comparison is in one coordinate space.
///
/// Returns `false` whenever the answer cannot be established (no window id,
/// untranslatable frame, unreadable focused element or rect). That is the
/// conservative direction: an unprovable focus escalates to the stronger rung
/// rather than being reported as success.
///
/// フォーカスを合わせるためのピクセル指定クリックの後に、
/// その点を含む要素へ実際にフォーカスが移ったか確かめる。
///
/// バックグラウンドでフォーカスを合わせるクリックは effect が "unverifiable" となる。
/// この読み戻しで focus_by_pixel は最初の方法で目的を達したか、実クリックがなお必要かを判断できる。
/// ウィンドウ相対ピクセルから画面座標への変換はクリックの際と同じものを使い、同一の座標系で比較する。
///
/// ウィンドウ ID がない、矩形を座標変換できない、フォーカス中の
/// 要素やその矩形を読めないなど、確認できない場合は false を返す。
/// フォーカスの移動を証明できないときは成功とせず、次の方法を検討する。
async fn pixel_focus_landed(pid: i32, window_id: Option<u32>, x: f64, y: f64) -> bool {
    let Some(wid) = window_id else {
        return false;
    };
    tokio::task::spawn_blocking(move || {
        let Ok(frame) = px_frame::resolve_window_px_frame(wid) else {
            return false;
        };
        let (screen_x, screen_y, _, _) = frame.to_screen(x, y);
        unsafe {
            let Some(focused) = crate::ax::bindings::focused_element_of_pid(pid) else {
                return false;
            };
            let rect = crate::ax::bindings::element_screen_rect(focused);
            core_foundation::base::CFRelease(focused as core_foundation::base::CFTypeRef);
            let Some(rect) = rect else {
                return false;
            };
            point_within_rect(rect, screen_x, screen_y)
        }
    })
    .await
    .unwrap_or(false)
}

/// Whether `[x, y, width, height]` (screen coordinates, top-left origin)
/// contains the point. A degenerate rect never contains anything, so an app
/// reporting a zero-sized focused element escalates rather than false-confirms.
///
/// 左上を原点とする画面座標の矩形（x、y、幅、高さ）が、指定点を含むかを判定する。
/// 面積のない矩形にはどの点も含まれない。
/// アプリがフォーカス中の要素を大きさゼロとして返しても、フォーカスの移動を成功扱いしない。
fn point_within_rect([rx, ry, rw, rh]: [f64; 4], x: f64, y: f64) -> bool {
    rw > 0.0 && rh > 0.0 && x >= rx && x < rx + rw && y >= ry && y < ry + rh
}

/// Thread-safe per-pid zoom context registry.
///
/// PID 別のズーム情報を複数スレッドから扱うレジストリ。
pub struct ZoomRegistry {
    inner: std::sync::Mutex<HashMap<i32, ZoomContext>>,
}

impl Default for ZoomRegistry {
    fn default() -> Self {
        Self::new()
    }
}

// 【補足】Mutex<HashMap> による単純なスレッドセーフ表。zoom ツールが set し、click(from_zoom=true) が get する。
impl ZoomRegistry {
    pub fn new() -> Self {
        Self {
            inner: std::sync::Mutex::new(HashMap::new()),
        }
    }

    pub fn set(&self, pid: i32, ctx: ZoomContext) {
        self.inner.lock().unwrap().insert(pid, ctx);
    }

    pub fn get(&self, pid: i32) -> Option<ZoomContext> {
        self.inner.lock().unwrap().get(&pid).copied()
    }
}

/// Tracks the per-(pid, window_id) ratio applied by `max_image_dimension`
/// downscaling.
///
/// `ratio = original_dim / resized_dim` — multiply resized image coordinates
/// by this to recover original (native) window-local pixel coordinates.
/// Mirrors Swift's `ImageResizeRegistry`.
///
/// Keyed per window, matching the element cache and the element-token
/// registry. A pid-only key leaked the ratio recorded while snapshotting
/// window A into pixel clicks aimed at window B of the same pid, sending them
/// off-target (issue #2237).
///
/// max_image_dimension による縮小の倍率を、PID と window_id の組ごとに記録する。
///
/// ratio は元の寸法を縮小後の寸法で割った値。
/// 縮小画像上の座標に掛けると、元のウィンドウ内のネイティブピクセル座標に戻る。
/// Swift の ImageResizeRegistry と同じ計算。
///
/// 要素キャッシュや要素トークンのレジストリと同じく、キーをウィンドウ単位にする。
/// 以前は PID だけをキーにしたため、ウィンドウ A の取得時に保存した倍率が
/// 同一プロセスのウィンドウ B のクリックにも使われ、対象からずれていた（#2237）。
pub struct ResizeRegistry {
    inner: std::sync::Mutex<HashMap<(i32, u32), f64>>,
}

impl Default for ResizeRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl ResizeRegistry {
    pub fn new() -> Self {
        Self {
            inner: std::sync::Mutex::new(HashMap::new()),
        }
    }

    /// Record that (pid, window_id)'s screenshot was downscaled by `ratio`.
    ///
    /// 指定の PID と window_id のスクリーンショットに適用した縮小倍率 ratio を記録する。
    pub fn set_ratio(&self, pid: i32, window_id: u32, ratio: f64) {
        self.inner.lock().unwrap().insert((pid, window_id), ratio);
    }

    /// Remove the ratio entry for one window (no active downscale).
    ///
    /// そのウィンドウでは縮小していないため、倍率の記録を消す。
    pub fn clear_ratio(&self, pid: i32, window_id: u32) {
        self.inner.lock().unwrap().remove(&(pid, window_id));
    }

    /// The ratio for a window, or `None` if no downscale happened.
    ///
    /// `window_id: None` is the screen-scope (legacy) path: it returns a ratio
    /// only when every window recorded for `pid` agrees on one, so a
    /// window-less caller can never inherit some other window's scale. That
    /// preserves today's behaviour for the single-window case without guessing
    /// across windows.
    ///
    /// ウィンドウの縮小倍率を返す。
    /// 縮小していなければ None。
    ///
    /// window_id が None なら、画面全体を扱う従来の呼び出しとして処理する。
    /// 指定 PID について記録したすべてのウィンドウの倍率が一致したときだけ値を返す。
    /// 単一ウィンドウの場合は従来どおりで、複数ある場合にも別のウィンドウの倍率を推測で流用しない。
    pub fn ratio(&self, pid: i32, window_id: Option<u32>) -> Option<f64> {
        let inner = self.inner.lock().unwrap();
        match window_id {
            Some(wid) => inner.get(&(pid, wid)).copied(),
            None => {
                let mut agreed: Option<f64> = None;
                for (_, ratio) in inner.iter().filter(|((p, _), _)| *p == pid) {
                    match agreed {
                        None => agreed = Some(*ratio),
                        Some(seen) if (seen - *ratio).abs() < 1e-9 => {}
                        Some(_) => return None,
                    }
                }
                agreed
            }
        }
    }
}

/// Runtime-mutable driver configuration persisted across calls within a session.
///
/// 実行中に変更でき、同じセッション内の呼び出し間で値を保持するドライバー設定。
pub struct DriverConfig {
    /// Max screenshot dimension (0 = no limit). Applied during screenshot/zoom.
    /// Default 1568 matches Swift's `CuaDriverConfig.defaultMaxImageDimension` —
    /// the long edge is downscaled to this before encoding.
    ///
    /// スクリーンショットの最大寸法。
    /// 0 は無制限。
    /// 画面のキャプチャやズーム時にはエンコード前に長辺をこの寸法に縮小する。
    /// 既定値の 1568 は Swift の CuaDriverConfig.defaultMaxImageDimension と同じ。
    pub max_image_dimension: u32,
}

impl Default for DriverConfig {
    fn default() -> Self {
        Self {
            max_image_dimension: 1568,
        }
    }
}

/// Path to the persistent JSON config file shared by the CLI and MCP session.
///
/// CLI と MCP セッションが共通で使う、永続化用の JSON 設定ファイルのパス。
pub fn config_file_path() -> std::path::PathBuf {
    let home = std::env::var("HOME").unwrap_or_default();
    std::path::PathBuf::from(format!("{home}/.cua-driver/config.json"))
}

/// Load `DriverConfig` from `~/.cua-driver/config.json`, falling back to
/// defaults for any missing or unrecognised keys.  Called at MCP startup so
/// that `qwen-cua-driver config set capture_mode vision` (CLI) carries over into
/// the next MCP session without requiring a per-call `set_config`.
///
/// ~/.cua-driver/config.json から DriverConfig を読み込み、
/// 指定がない、または認識できないキーには既定値を使う。
/// MCP の起動時に読み込むので、CLI で qwen-cua-driver config set capture_mode vision を
/// 実行すると、呼び出しごとに set_config し直さず次の MCP セッションに設定を引き継げる。
pub fn load_driver_config() -> DriverConfig {
    let mut cfg = DriverConfig::default();
    let path = config_file_path();
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => return cfg, // no file yet — use defaults
                              // ファイルがまだない場合は既定値を使う。
    };
    let json: serde_json::Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => return cfg, // malformed file — use defaults
                              // ファイルの形式が不正なら既定値を使う。
    };
    // `capture_mode` is per-call now; old on-disk `capture_mode` and
    // `capture_scope` keys are intentionally inert.
    // 現在の capture_mode は呼び出しごとに指定する。
    // 旧設定ファイルに残った capture_mode と capture_scope は意図的に読み取らない。
    if let Some(v) = json.get("max_image_dimension").and_then(|v| v.as_u64()) {
        if let Ok(v32) = u32::try_from(v) {
            cfg.max_image_dimension = v32;
        }
    }
    cfg
}

/// Convert native pixels from `get_desktop_state` into the logical point space
/// used by CoreGraphics input APIs. Retina scaled modes cannot rely on the
/// nominal backing factor alone, so derive the ratio from the actual PNG.
///
/// get_desktop_state のネイティブピクセル座標を、CoreGraphics の入力 API が使う論理ポイントに変換する。
/// Retina のスケーリング表示では公称のバッキング倍率だけに頼れないため、実際の PNG から比率を求める。
pub async fn desktop_screenshot_point(x: f64, y: f64) -> (f64, f64) {
    if cua_driver_core::tool::computer_use_native_dispatch() {
        return (x, y);
    }
    let ratio = tokio::task::spawn_blocking(|| {
        let logical_w = get_screen_size::main_screen_size().map(|(w, _, _)| w as f64);
        let shot_w = crate::capture::screenshot_display_bytes()
            .ok()
            .and_then(|png| crate::capture::png_dimensions(&png).ok())
            .map(|(w, _)| w as f64);
        match (shot_w, logical_w) {
            (Some(sw), Some(lw)) if lw > 0.0 && sw > lw => sw / lw,
            _ => 1.0,
        }
    })
    .await
    .unwrap_or(1.0);
    (x / ratio, y / ratio)
}

/// Persist a single key/value pair to `~/.cua-driver/config.json`.
/// Merges with any existing file contents so other keys are preserved.
/// Returns `Err` if the directory cannot be created or the file cannot be written.
///
/// ~/.cua-driver/config.json にキーと値を 1 組保存する。
/// 既存の内容に統合して、ほかのキーの値を保つ。
/// ディレクトリを作成できない、またはファイルを書き込めない場合は Err を返す。
pub fn write_driver_config_key(key: &str, value: &serde_json::Value) -> Result<(), String> {
    let path = config_file_path();
    let mut json: serde_json::Value = path
        .exists()
        .then(|| std::fs::read_to_string(&path).ok())
        .flatten()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    json[key] = value.clone();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    std::fs::write(&path, body).map_err(|e| e.to_string())?;
    Ok(())
}

/// Per-session config overrides layered over the global persisted `DriverConfig`.
///
/// The qwen-cua-driver daemon is one shared process: every `qwen-cua-driver mcp` proxy
/// connects to it and shares its `ToolState`. `DriverConfig` is therefore
/// multi-tenant AND persisted to disk — so without session scoping, session A's
/// `set_config capture_mode=vision` clobbers session B's value and flips the
/// on-disk default under everyone. These overrides fix that: a named MCP session
/// gets an in-memory, non-persisted override keyed by its `_session_id`; the
/// anonymous session (CLI / one-shot `call`) still writes the shared global +
/// disk. `None` fields mean "fall through to the global layer".
///
/// グローバルに保存した DriverConfig より優先して使う、セッション別の設定。
///
/// qwen-cua-driver デーモンは全セッションで一つのプロセスを共有する。
/// 各 qwen-cua-driver mcp プロキシがそこに接続し、同じ ToolState を使う。
/// DriverConfig は全セッションで共有されディスクにも保存されるので、
/// セッションを区別しないと、セッション A の set_config capture_mode=vision が
/// セッション B の値を上書きし、全員が使うディスク上の既定値まで変えてしまう。
/// そこで名前付き MCP セッションの変更は _session_id ごとにメモリに保持してディスクに
/// 書かず、匿名セッション（CLI や単発の call）は従来どおり共有設定とディスクに書く。
/// 個々のフィールドが None ならグローバルな設定を使う。
#[derive(Clone, Default)]
pub struct ConfigOverrides {
    pub max_image_dimension: Option<u32>,
}

/// Thread-safe map of `session_id` → `ConfigOverrides`, mirroring
/// `CursorRegistry`'s registry shape. Cleared per session on `session_end`.
///
/// session_id をキーに ConfigOverrides を保持する、スレッドセーフなマップ。
/// CursorRegistry と同じ構成をとり、session_end の際に対象セッションの項目を消す。
pub struct SessionConfigRegistry {
    inner: std::sync::Mutex<HashMap<String, ConfigOverrides>>,
}

impl SessionConfigRegistry {
    pub fn new() -> Self {
        Self {
            inner: std::sync::Mutex::new(HashMap::new()),
        }
    }

    /// Merge `delta` into `session`'s overrides (only the `Some` fields of
    /// `delta` overwrite; existing overrides for unset fields are preserved).
    ///
    /// セッションの設定に delta を反映する。
    /// delta のうち Some のフィールドだけが既存値を上書きし、
    /// 未指定のフィールドに対する以前の設定は保持する。
    pub fn set(&self, session: &str, delta: ConfigOverrides) {
        // Write-boundary resurrection guard: keyed by session_id, so an
        // in-flight set_config that lands AFTER session_end (passed the dispatch
        // gate, then the proxy died and the reaper cleared this session's
        // overrides) must NOT re-create the entry — it would be invisible and
        // never reaped again. `fire_session_end` marks ENDED_SESSIONS *before*
        // running the config-clear hook, so this check is authoritative.
        // 書き込み時に終了済みセッションの項目が復活することを防ぐ。
        // ディスパッチ時の判定を通った set_config が実行中のままプロキシが
        // 終了し、後始末のフックで設定が消去された場合がある。
        // その後に書き込みが届いても、再度削除する機会のない項目を作り直してはならない。
        // fire_session_end は設定消去のフックを呼ぶ前に ENDED_SESSIONS に
        // 記録するため、ここで終了状態を判断できる。
        if cua_driver_core::session::is_session_ended(session) {
            return;
        }
        let mut map = self.inner.lock().unwrap();
        let entry = map.entry(session.to_owned()).or_default();
        if delta.max_image_dimension.is_some() {
            entry.max_image_dimension = delta.max_image_dimension;
        }
    }

    /// Resolve the effective `max_image_dimension` for `session`, layering its
    /// override over the global `DriverConfig`. `session = None` (anonymous)
    /// returns the global value verbatim.
    ///
    /// この session に適用する max_image_dimension を返す。
    /// セッションの設定があればグローバルな DriverConfig より優先する。
    /// 匿名セッションを示す None の場合はグローバルな値をそのまま使う。
    pub fn effective_max_image_dimension(
        &self,
        session: Option<&str>,
        global: &DriverConfig,
    ) -> u32 {
        let ov = session.and_then(|s| self.inner.lock().unwrap().get(s).cloned());
        match ov {
            Some(ov) => ov.max_image_dimension.unwrap_or(global.max_image_dimension),
            None => global.max_image_dimension,
        }
    }

    /// Drop `session`'s overrides. No-op for an unknown id (so `session_end`
    /// for an anonymous / never-set session is harmless).
    ///
    /// セッションの個別設定を取り除く。
    /// 未知の ID は何もしないので、匿名セッションや一度も
    /// 設定しなかったセッションの session_end からも呼べる。
    pub fn clear(&self, session: &str) {
        self.inner.lock().unwrap().remove(session);
    }
}

impl Default for SessionConfigRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// Shared state passed to all tools.
///
/// 全ツールに渡す共有状態。
pub struct ToolState {
    pub element_cache: Arc<ElementCache>,
    pub cursor_registry: Arc<CursorRegistry>,
    pub zoom_registry: Arc<ZoomRegistry>,
    pub resize_registry: Arc<ResizeRegistry>,
    pub observation_revisions: Arc<MacObservationRevisions>,
    app_monitors: std::sync::Mutex<std::collections::HashMap<i32, AppMonitors>>,
    watched_targets: std::sync::Mutex<std::collections::HashSet<(i32, u32)>>,
    watcher_started: std::sync::atomic::AtomicBool,
    /// Global, disk-persisted config — the base layer and the only one the
    /// anonymous session / CLI writes.
    ///
    /// ディスクに保存するグローバル設定。
    /// 個別設定の基準になり、匿名セッションと CLI が書き込むのはこの設定だけ。
    pub config: Arc<std::sync::RwLock<DriverConfig>>,
    /// Per-MCP-session in-memory config overrides layered over `config`.
    ///
    /// config より優先する、MCP セッションごとのメモリ上の設定。
    pub session_config: Arc<SessionConfigRegistry>,
    /// Open CDP connections, one per port, reused across `insert_text` /
    /// `type_keystrokes` calls instead of reconnecting fresh every time —
    /// see `CdpSessionCache` for why (Chrome's "allow remote debugging"
    /// popup fires on every new connection, not once per session).
    ///
    /// 開いている CDP 接続をポートごとに一つ保持し、insert_text
    /// や type_keystrokes の呼び出しごとに接続し直さず再利用する。
    /// Chrome のリモートデバッグ許可ダイアログはセッション単位ではなく接続を新しくするたびに表示されるため。
    /// CdpSessionCache の説明を参照。
    pub cdp_sessions: Arc<crate::browser::CdpSessionCache>,
    /// Whether the runtime owner installed the AppKit main-thread cursor
    /// overlay facility. Imported SDK runtimes deliberately leave this false;
    /// explicit cursor-overlay methods must refuse instead of reporting a
    /// successful no-op.
    ///
    /// ランタイムの所有者が AppKit のメインスレッドでカーソルオーバーレイを使えるようにしたかを示す。
    /// SDK として組み込んだランタイムでは意図的に false にする。
    /// オーバーレイを明示的に使うメソッドは、何もせず成功を返すのではなく利用不能と返す必要がある。
    pub cursor_overlay_available: bool,
    /// Direct and embedded hosts own TCC request UX. Their runtime may inspect
    /// permission state but must not raise Cua-owned prompts.
    ///
    /// 直接実行するホストや組み込みホストでは、TCC の許可を求める UI はホストが担当する。
    /// ランタイムから状態を確認することはできるが、Cua 自身の許可ダイアログは表示しない。
    pub host_owns_permission_ux: bool,
    /// Advisory host identity for permission diagnostics only.
    ///
    /// 権限の診断で参考情報として使うホストの識別情報。
    pub host_bundle_id: Option<String>,
}

// 【補足】watch_app で監視中のアプリごとの監視ハンドル（フォーカス変化の追跡と、メニュー通知の監視）。
struct AppMonitors {
    focus: crate::input::app_focus::FocusLease,
    menu: Option<Arc<crate::ax::menu::MenuMonitor>>,
}

impl Default for ToolState {
    fn default() -> Self {
        Self::new(false, false, None)
    }
}

impl ToolState {
    fn new(
        cursor_overlay_available: bool,
        host_owns_permission_ux: bool,
        host_bundle_id: Option<String>,
    ) -> Self {
        Self {
            element_cache: Arc::new(ElementCache::new()),
            cursor_registry: Arc::new(CursorRegistry::new()),
            zoom_registry: Arc::new(ZoomRegistry::new()),
            resize_registry: Arc::new(ResizeRegistry::new()),
            observation_revisions: Arc::new(MacObservationRevisions::new()),
            app_monitors: std::sync::Mutex::new(Default::default()),
            watched_targets: std::sync::Mutex::new(Default::default()),
            watcher_started: std::sync::atomic::AtomicBool::new(false),
            // Load persisted config from ~/.cua-driver/config.json so that
            // `qwen-cua-driver config set` changes carry over into MCP sessions.
            // ~/.cua-driver/config.json の保存済み設定を読み込み、
            // qwen-cua-driver config set による変更を MCP セッションにも反映する。
            config: Arc::new(std::sync::RwLock::new(load_driver_config())),
            session_config: Arc::new(SessionConfigRegistry::new()),
            cdp_sessions: Arc::new(crate::browser::CdpSessionCache::new()),
            cursor_overlay_available,
            host_owns_permission_ux,
            host_bundle_id,
        }
    }

    // 【補足】pid のアプリのフォーカス・メニュー監視を開始する（既に監視中なら古くなったメニュー監視だけ張り直す）。
    // 冒頭の retain で、もう有効でない監視（終了したアプリ等）を表から掃除する。
    pub(crate) fn watch_app(&self, pid: i32) -> anyhow::Result<()> {
        let mut monitors = self
            .app_monitors
            .lock()
            .map_err(|_| anyhow::anyhow!("app monitor registry poisoned"))?;
        monitors.retain(|_, monitor| monitor.focus.is_current());
        if let Some(monitor) = monitors.get_mut(&pid) {
            if monitor.menu.as_ref().is_some_and(|menu| !menu.is_current()) {
                monitor.menu = crate::ax::menu::track(pid).ok();
            }
            return Ok(());
        }
        let focus = crate::input::app_focus::track(pid)?;
        let menu = match crate::ax::menu::track(pid) {
            Ok(menu) => Some(menu),
            Err(error) => {
                tracing::debug!(pid, %error, "app menu notifications unavailable");
                None
            }
        };
        monitors.insert(pid, AppMonitors { focus, menu });
        Ok(())
    }

    // 【補足】(pid, window_id) を監視対象に加え、初回だけ背景スレッド「cua-ax-target-sweeper」を起動する。
    // スレッドは 500ms ごとに、プロセスやウィンドウが消えた対象のキャッシュ（要素キャッシュ・観測リビジョン・
    // element_token）を破棄する。古いトークンで閉じたウィンドウの位置を操作する事故を防ぐため。
    // Arc::downgrade で弱参照（Weak）を持たせ、ToolState が破棄されたらスレッドも終了する（循環参照の回避）。
    pub(crate) fn watch_target(self: &Arc<Self>, pid: i32, window_id: u32) {
        self.watched_targets
            .lock()
            .unwrap()
            .insert((pid, window_id));
        if self
            .watcher_started
            .swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            return;
        }
        let weak = Arc::downgrade(self);
        if std::thread::Builder::new()
            .name("cua-ax-target-sweeper".into())
            .spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_millis(500));
                let Some(state) = weak.upgrade() else {
                    break;
                };
                let targets = state
                    .watched_targets
                    .lock()
                    .unwrap()
                    .iter()
                    .copied()
                    .collect::<Vec<_>>();
                // A live dialog can change compositor layers when activated.
                // Discovery filters must not turn that into a closed target.
                // 開いたままのダイアログでも、アクティブになるとコンポジター上のレイヤーが変わることがある。
                // 検出フィルターの対象から外れただけで、閉じたと判断してはならない。
                let windows = crate::windows::all_windows_any_layer();
                for (pid, window_id) in targets {
                    let process_alive = unsafe { libc::kill(pid, 0) } == 0
                        || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
                    let window_alive = windows
                        .iter()
                        .any(|window| window.pid == pid && window.window_id == window_id);
                    if process_alive && window_alive {
                        continue;
                    }
                    state.element_cache.clear_target(pid, window_id);
                    state.observation_revisions.clear_target(pid, window_id);
                    if process_alive {
                        cua_driver_core::element_token::global().clear_target(pid, window_id);
                    } else {
                        cua_driver_core::element_token::global().clear_pid(pid);
                    }
                    state
                        .watched_targets
                        .lock()
                        .unwrap()
                        .remove(&(pid, window_id));
                }
            })
            .is_err()
        {
            self.watcher_started
                .store(false, std::sync::atomic::Ordering::Release);
        }
    }
}

// 【補足】カーソルオーバーレイを描けない実行環境（SDK 組み込み等）で、カーソル系ツールが返す共通の拒否結果。
// 「何もせず成功」と返すと、利用者は表示されたと誤解するため明示的に拒否する。
pub(crate) fn cursor_overlay_unavailable() -> cua_driver_core::protocol::ToolResult {
    let message = "macOS agent cursor overlay is unavailable: this runtime owner has no certified \
                   AppKit main-thread host adapter or no Window Server graphic-session access; \
                   use a GUI private worker or standalone service for cursor-overlay controls";
    cua_driver_core::protocol::ToolResult::error(message).with_structured(serde_json::json!({
        "status": "refused",
        "refusal": {
            "code": "facility_unavailable",
            "facility": "macos_cursor_overlay",
            "message": message,
        }
    }))
}

/// Register all macOS tools into the registry. `compat=true` swaps the
/// regular `screenshot` tool for the Claude Code computer-use compat
/// variant — same name, stricter args, window-scoped JPEG @ 85% + a text
/// note telling the caller to use pixel-addressed tools.
///
/// macOS の全ツールをレジストリに登録する。
/// compat=true なら、通常の screenshot ツールを同名の Claude Code computer-use 互換版に入れ替える。
/// 互換版は引数の制約が厳しく、指定したウィンドウを品質 85% の JPEG で
/// 返し、ピクセル指定のツールを使うよう案内文を添える。
pub fn register_all(
    registry: &mut ToolRegistry,
    compat: bool,
    cursor_overlay_available: bool,
    host_owns_permission_ux: bool,
    host_bundle_id: Option<String>,
) {
    // 【補足】登録の流れ:
    //   1. 全ツールで共有する ToolState を 1 つ作る（Arc で参照カウント共有）
    //   2. セッションごとのカーソル状態を報告する読み取り関数、ランタイム終了時・セッション終了時/復帰時の
    //      後始末フックを登録する
    //   3. 各ツールを登録する。入力系は pid_window_guarded でウィンドウ曖昧性ガードを付ける
    //   4. クロスプラットフォームのツール（page, ブラウザ, 録画, セッション）に macOS 実装を差し込んで登録する
    let state = Arc::new(ToolState::new(
        cursor_overlay_available,
        host_owns_permission_ux,
        host_bundle_id,
    ));
    let cursor_outcome_reader = {
        let cursor_registry = state.cursor_registry.clone();
        cua_driver_core::session::register_scoped_cursor_outcome_reader(std::sync::Arc::new(
            move |session_id| {
                let state = cursor_registry.get(session_id);
                let motion_customized = state.is_some()
                    && crate::cursor::overlay::current_motion(session_id)
                        != cursor_overlay::MotionConfig::default();
                let active_cursor_count = cursor_registry
                    .all_states()
                    .iter()
                    .filter(|state| state.config.cursor_id != "default")
                    .count()
                    .max(1);
                match state {
                    Some(state) => cua_driver_core::session::bounded_cursor_outcome(
                        true,
                        state.config.enabled,
                        crate::cursor::overlay::is_visible_for_session(session_id),
                        Some(state.config.theme_id.as_str()),
                        motion_customized,
                        active_cursor_count,
                    ),
                    None => cua_driver_core::session::bounded_cursor_outcome(
                        false,
                        false,
                        false,
                        None,
                        false,
                        active_cursor_count,
                    ),
                }
            },
        ))
    };
    registry.retain_cursor_outcome_reader(cursor_outcome_reader);
    if let Some(runtime_scope) = cua_driver_core::tool::current_dispatch_runtime_scope() {
        let prefix = format!("__cua_runtime_{runtime_scope}:");
        let cursor_registry = state.cursor_registry.clone();
        let observation_revisions = state.observation_revisions.clone();
        registry.retain_runtime_cleanup(move || {
            cua_driver_core::pip_hook::remove_runtime(&prefix);
            for cursor in cursor_registry
                .all_states()
                .into_iter()
                .filter(|cursor| cursor.config.cursor_id.starts_with(&prefix))
            {
                cursor_registry.remove(&cursor.config.cursor_id);
                crate::cursor::overlay::remove_cursor(cursor.config.cursor_id);
            }
            observation_revisions.clear_runtime(&runtime_scope);
            cua_driver_core::observation_revision::revision_tokens().clear_runtime(&runtime_scope);
        });
    }
    // Drop a disconnecting session's config overrides + owned cursor on
    // `session_end`. The daemon fans the session id out to this hook;
    // recording ownership is handled separately on the core RecordingSession.
    // 切断したセッションの個別設定と所有するカーソルは session_end で取り除く。
    // デーモンからこのフックにはセッション ID が渡される。
    // 録画の所有関係はコアの RecordingSession で別に扱う。
    {
        let session_config = state.session_config.clone();
        let cursor_registry = state.cursor_registry.clone();
        let observation_revisions = state.observation_revisions.clone();
        let registration =
            cua_driver_core::session::register_scoped_session_end_hook(move |session_id| {
                cua_driver_core::pip_hook::remove_session(session_id);
                session_config.clear(session_id);
                observation_revisions.clear_session(session_id);
                cua_driver_core::observation_revision::revision_tokens().clear_session(session_id);
                // Per-session agent cursor: the session_id is the cursor key when
                // the caller gave no explicit cursor_id, so dropping it here both
                // prunes the metadata registry and stops the overlay painting that
                // session's cursor. Both paths guard "default" so the anonymous /
                // one-shot cursor survives. Anonymous sessions that never created a
                // cursor are a harmless no-op.
                // セッション専用のエージェントカーソル。
                // 呼び出し元が cursor_id を明示しなければ session_id がカーソルキーになる。
                // ここで削除するとメタデータのレジストリから消え、オーバーレイもそのカーソルの描画を止める。
                // どちらも "default" を保護し、匿名または単発実行のカーソルは保持する。
                // カーソルを一度も作らなかった匿名セッションでは何も起きない。
                cursor_registry.remove(session_id);
                crate::cursor::overlay::remove_cursor(session_id.to_owned());
            });
        registry.retain_session_end_hook(registration);
        let revive_registration =
            cua_driver_core::session::register_scoped_session_revive_hook(move |session_id| {
                crate::cursor::overlay::revive_cursor(session_id.to_owned());
            });
        registry.retain_session_revive_hook(revive_registration);
    }

    cua_driver_core::desktop_keyboard::register(
        registry,
        Arc::new(crate::input::keyboard::DesktopKeyboard),
    );
    registry.register(Box::new(list_apps::ListAppsTool));
    registry.register(Box::new(list_windows::ListWindowsTool));
    registry.register(Box::new(get_window_state::GetWindowStateTool::new(
        state.clone(),
    )));
    registry.register(Box::new(
        cua_driver_core::expectation::VerifyStateTool::new(Arc::new(
            cua_driver_core::expectation::ToolObservationProvider::new(
                Arc::new(list_windows::ListWindowsTool),
                Arc::new(get_window_state::GetWindowStateTool::new(state.clone())),
            ),
        )),
    ));
    registry.register(Box::new(launch_app::LaunchAppTool));
    registry.register(Box::new(kill_app::KillAppTool));
    let pid_window_candidates: WindowTargetCandidates = Arc::new(pid_window_target_candidates);
    registry.register(pid_window_guarded(
        bring_to_front::BringToFrontTool,
        &pid_window_candidates,
    ));
    registry.register(Box::new(set_window_frame::SetWindowFrameTool));
    registry.register(Box::new(invoke_menu::InvokeMenuTool));
    registry.register(pid_window_guarded(
        click::ClickTool::new(state.clone()),
        &pid_window_candidates,
    ));
    registry.register(pid_window_guarded(
        double_click::DoubleClickTool::new(state.clone()),
        &pid_window_candidates,
    ));
    registry.register(pid_window_guarded(
        right_click::RightClickTool::new(state.clone()),
        &pid_window_candidates,
    ));
    registry.register(pid_window_guarded(
        drag::DragTool::new(state.clone()),
        &pid_window_candidates,
    ));
    registry.register(pid_window_guarded(
        type_text::TypeTextTool::new(state.clone()),
        &pid_window_candidates,
    ));
    registry.register(pid_window_guarded(
        press_key::PressKeyTool::new(state.clone()),
        &pid_window_candidates,
    ));
    registry.register(pid_window_guarded(
        hotkey::HotkeyTool::new(state.clone()),
        &pid_window_candidates,
    ));
    registry.register(pid_window_guarded(
        set_value::SetValueTool::new(state.clone()),
        &pid_window_candidates,
    ));
    registry.register(pid_window_guarded(
        scroll::ScrollTool::new(state.clone()),
        &pid_window_candidates,
    ));
    registry.register(pid_window_guarded(
        perform_secondary_action::PerformSecondaryActionTool::new(state.clone()),
        &pid_window_candidates,
    ));
    cua_driver_core::clipboard::register_clipboard_tools(
        registry,
        Arc::new(clipboard::MacosClipboard::new()),
    );
    // The standalone `screenshot` tool was removed (#1692). The pixel-grounding
    // screenshot the Claude Code computer-use compat loop relies on now comes
    // from `get_window_state` (which always returns BOTH the tree AND a
    // screenshot — perception is mode-agnostic; `capture_mode` is deprecated/
    // ignored) for a window, or `get_desktop_state` for the whole screen.
    // `compat` no longer gates a tool swap here — the flag's live purpose is to
    // register the MCP server under the `cua-computer-use` name, which is what
    // triggers Claude Code's computer-use beta-tool injection (see cli.rs).
    // 単独の screenshot ツールは #1692 で削除された。
    // Claude Code の computer-use 互換処理でピクセル位置を判断する画像は、
    // ウィンドウなら get_window_state、画面全体なら get_desktop_state から取得する。
    // get_window_state はモードにかかわらずツリーと画像をともに
    // 返し、従来の capture_mode は非推奨で指定は無視する。
    // 現在の compat はツールの入れ替えに使わず、MCP サーバーを
    // cua-computer-use という名前で登録するために使う。
    // Claude Code はその名前で computer-use のベータツールを追加する（cli.rs を参照）。
    let _ = compat;
    registry.register(Box::new(get_screen_size::GetScreenSizeTool));
    registry.register(Box::new(get_desktop_state::GetDesktopStateTool));
    registry.register(Box::new(get_cursor_position::GetCursorPositionTool));
    registry.register(Box::new(move_cursor::MoveCursorTool::new(state.clone())));
    registry.register(Box::new(cursor_tools::SetAgentCursorEnabledTool::new(
        state.clone(),
    )));
    registry.register(Box::new(paste::PasteTool::new(state.clone())));
    registry.register(Box::new(select_text::SelectTextTool::new(state.clone())));
    registry.register(Box::new(cursor_tools::SetAgentCursorMotionTool::new(
        state.clone(),
    )));
    registry.register(Box::new(cursor_tools::SetAgentCursorThemeTool::new(
        state.clone(),
    )));
    registry.register(Box::new(cursor_tools::GetAgentCursorStateTool::new(
        state.clone(),
    )));
    registry.register(Box::new(check_permissions::CheckPermissionsTool::new(
        state.clone(),
    )));
    // `health_report` — single-call end-to-end diagnostics. Stable
    // schema_version="1" contract aimed at downstream consumers who must
    // not have to know qwen-cua-driver internals. Provider is platform-specific; tool plumbing is in
    // `cua_driver_core::health_report`.
    // health_report は一度の呼び出しで一連の診断を行う。
    // schema_version が "1" の安定した仕様により、利用側は qwen-cua-driver の内部を知らずに使える。
    // 診断を実行するプロバイダーはプラットフォームごとに用意し、
    // ツール共通の処理は cua_driver_core::health_report が担う。
    registry.register(Box::new(
        cua_driver_core::health_report::HealthReportTool::new(Arc::new(
            health_report::MacosHealthProvider,
        )),
    ));
    registry.register(Box::new(get_config::GetConfigTool::new(state.clone())));
    registry.register(Box::new(set_config::SetConfigTool::new(state.clone())));
    registry.register(Box::new(
        get_accessibility_tree::GetAccessibilityTreeTool::new(state.clone()),
    ));
    registry.register(Box::new(zoom::ZoomTool {
        state: state.clone(),
    }));
    // `type_text_chars` is intentionally NOT registered — Swift treats it as
    // a deprecated alias for `type_text` resolved at invoke time in
    // mcp-server's `ToolRegistry::invoke`. Keeping it out of the registry
    // means it doesn't show up in `tools/list` either, matching Swift's
    // ToolRegistry.swift (`type_text_chars` not in `handlers`) and the
    // platform-windows::build_registry which uses the same convention.
    // Touch the struct so it stays in this crate for the alias resolver.
    // type_text_chars は意図的に登録しない。
    // Swift と同じく、非推奨の type_text の別名として
    // mcp-server の ToolRegistry::invoke が実行時に解決する。
    // 登録しないため tools/list にも現れず、Swift の ToolRegistry.swift
    // の handlers に含めない方式や Windows の build_registry と一致する。
    // 別名の解決に使えるよう、このクレートには構造体への参照を残す。
    let _: &type_text_chars::TypeTextCharsTool =
        &type_text_chars::TypeTextCharsTool::new(state.clone());
    // Cross-platform `page` tool definition lives in mcp-server; macOS plugs in
    // its Apple-Events / CDP / AX-tree backend here.
    // プラットフォーム共通の page ツール定義は mcp-server にあり、
    // ここでは macOS 用に Apple Events、CDP、AX ツリーを使うバックエンドを組み込む。
    registry.register(Box::new(cua_driver_core::page::PageTool::new(Arc::new(
        page::MacOsPageBackend::new(state.clone()),
    ))));
    let browser_engine = cua_driver_core::browser::BrowserEngine::new_with_runtime_services(
        Arc::new(crate::browser::MacOsBrowserPlatform::new(
            state.cursor_registry.clone(),
        )),
        registry.approval_broker(),
        registry.protected_resource_ownership(),
    );
    cua_driver_core::browser::register_browser_tools(&browser_engine, registry);
    // Recording / replay + session-lifecycle tools are platform-independent.
    // 録画・再生とセッションのライフサイクルを扱うツールはプラットフォームに依存しない。
    registry.register_recording_tools();
    registry.register_session_tools();
}

#[cfg(test)]
mod session_config_guard_tests {
    // 【補足】セッション別設定が、終了済みセッションでは作り直されず、生存中のセッションでは反映されることを検証する。
    use super::*;
    use cua_driver_core::session::fire_session_end;

    fn overrides(max_dim: u32) -> ConfigOverrides {
        ConfigOverrides {
            max_image_dimension: Some(max_dim),
        }
    }

    #[test]
    fn ended_session_config_set_is_noop() {
        // THE FIX (config side): an ended session id keys the overrides map, so
        // an in-flight set_config after session_end must not re-create the entry
        // the reaper's clear hook removed. effective then falls back to global.
        // 設定側の回帰テスト。
        // 個別設定のキーはセッション ID なので、session_end の後に処理中の
        // set_config が到着しても、終了フックで消した項目を作り直してはならない。
        // その後の有効値はグローバルな値に戻る。
        let reg = SessionConfigRegistry::new();
        let global = DriverConfig::default();
        let sid = "wb-config-ended-Q9R8S7";
        fire_session_end(sid);
        assert!(cua_driver_core::session::is_session_ended(sid));

        reg.set(sid, overrides(800));
        let dim = reg.effective_max_image_dimension(Some(sid), &global);
        assert_eq!(
            dim, global.max_image_dimension,
            "ended session must not get an override entry"
        );
    }

    #[test]
    fn live_session_config_set_takes_effect() {
        let reg = SessionConfigRegistry::new();
        let global = DriverConfig::default();
        let sid = "wb-config-live-T1U2V3";
        assert!(!cua_driver_core::session::is_session_ended(sid));
        reg.set(sid, overrides(800));
        let dim = reg.effective_max_image_dimension(Some(sid), &global);
        assert_eq!(dim, 800, "live session override must apply");
    }
}

#[cfg(test)]
mod resize_registry_tests {
    use super::ResizeRegistry;

    /// Issue #2237: the registry was keyed by pid alone, so the downscale
    /// ratio recorded while snapshotting one window was applied to pixel
    /// clicks aimed at another window of the same app.
    ///
    /// #2237 の回帰テスト。
    /// レジストリが PID だけをキーにしていたため、あるウィンドウの取得時に記録した
    /// 縮小倍率が、同じアプリの別のウィンドウのピクセル指定クリックに適用されていた。
    #[test]
    fn resize_ratio_is_keyed_per_window() {
        let reg = ResizeRegistry::new();
        reg.set_ratio(800, 11, 2.0);
        reg.set_ratio(800, 22, 1.25);
        assert_eq!(reg.ratio(800, Some(11)), Some(2.0));
        assert_eq!(reg.ratio(800, Some(22)), Some(1.25));
    }

    #[test]
    fn undownscaled_window_reports_no_ratio() {
        let reg = ResizeRegistry::new();
        reg.set_ratio(800, 11, 2.0);
        assert_eq!(
            reg.ratio(800, Some(22)),
            None,
            "window 22 was never downscaled; it must not inherit window 11's ratio"
        );
    }

    #[test]
    fn clearing_one_window_keeps_the_other() {
        let reg = ResizeRegistry::new();
        reg.set_ratio(800, 11, 2.0);
        reg.set_ratio(800, 22, 1.25);
        reg.clear_ratio(800, 11);
        assert_eq!(reg.ratio(800, Some(11)), None);
        assert_eq!(reg.ratio(800, Some(22)), Some(1.25));
    }

    #[test]
    fn distinct_pids_with_the_same_window_id_do_not_collide() {
        let reg = ResizeRegistry::new();
        reg.set_ratio(800, 11, 2.0);
        reg.set_ratio(900, 11, 3.0);
        assert_eq!(reg.ratio(800, Some(11)), Some(2.0));
        assert_eq!(reg.ratio(900, Some(11)), Some(3.0));
    }

    /// Screen-scope callers pass no window_id. One window (the common case)
    /// keeps working; disagreeing windows refuse to guess.
    ///
    /// 画面全体を対象とする呼び出しには window_id がない。
    /// 一般的な単一ウィンドウでは倍率を返し、複数のウィンドウで倍率が食い違ったら推測しない。
    #[test]
    fn screen_scope_lookup_only_answers_when_windows_agree() {
        let reg = ResizeRegistry::new();
        assert_eq!(reg.ratio(800, None), None, "nothing recorded yet");
        reg.set_ratio(800, 11, 2.0);
        assert_eq!(
            reg.ratio(800, None),
            Some(2.0),
            "single window is unambiguous"
        );
        reg.set_ratio(800, 22, 2.0);
        assert_eq!(reg.ratio(800, None), Some(2.0), "agreeing windows answer");
        reg.set_ratio(800, 33, 1.25);
        assert_eq!(
            reg.ratio(800, None),
            None,
            "disagreeing windows must not pick one arbitrarily"
        );
    }
}

#[cfg(test)]
mod cursor_overlay_facility_tests {
    use super::*;
    use cua_driver_core::tool::Tool;

    fn assert_facility_unavailable(result: cua_driver_core::protocol::ToolResult) {
        assert_eq!(result.is_error, Some(true));
        let refusal = result
            .structured_content
            .and_then(|value| value.get("refusal").cloned())
            .expect("structured refusal");
        assert_eq!(refusal["code"], "facility_unavailable");
        assert_eq!(refusal["facility"], "macos_cursor_overlay");
    }

    #[tokio::test]
    async fn cursor_control_refuses_without_main_thread_host_facility() {
        let state = Arc::new(ToolState::new(false, true, None));
        let result = cursor_tools::SetAgentCursorEnabledTool::new(state)
            .invoke(serde_json::json!({"enabled": true, "session": "test"}))
            .await;
        assert_facility_unavailable(result);
    }

    #[tokio::test]
    async fn window_cursor_move_refuses_without_main_thread_host_facility() {
        let state = Arc::new(ToolState::new(false, true, None));
        let result = move_cursor::MoveCursorTool::new(state)
            .invoke(serde_json::json!({"x": 10, "y": 20, "session": "test"}))
            .await;
        assert_facility_unavailable(result);
    }
}

// RecordingSession lives in cua-driver-core, but its `start()` pulls in the
// macOS cursor sampler (CoreGraphics), so the start-guard test runs here in
// platform-macos where build.rs links the frameworks — the core crate's test
// binary has no CoreGraphics linkage.
// RecordingSession は cua-driver-core にあるが、その start() は
// CoreGraphics を使う macOS のカーソルサンプラーを呼ぶ。
// このため開始前の判定を検証するテストは、build.rs でフレームワークをリンクする platform-macos に置く。
// コアクレートのテストバイナリは CoreGraphics をリンクしない。
#[cfg(test)]
mod pixel_focus_readback_tests {
    use super::point_within_rect;

    #[test]
    fn confirms_a_point_inside_the_focused_element() {
        let composer = [100.0, 800.0, 250.0, 24.0];
        assert!(point_within_rect(composer, 220.0, 812.0));
        assert!(
            point_within_rect(composer, 100.0, 800.0),
            "top-left is inside"
        );
    }

    #[test]
    fn rejects_a_point_outside_the_focused_element() {
        // The WhatsApp case: the click targeted the composer but focus stayed on
        // the transcript above it, so the clicked point is not inside the
        // focused element's rect and the caller must escalate.
        // WhatsApp で起きた例。
        // メッセージ入力欄をクリックしても、その上の会話履歴にフォーカスが残っていた。
        // クリック位置はフォーカス中の要素の矩形に含まれないため、呼び出し元は次の方法に切り替える必要がある。
        let transcript = [100.0, 100.0, 640.0, 690.0];
        assert!(!point_within_rect(transcript, 220.0, 812.0));
    }

    #[test]
    fn excludes_the_far_edges() {
        let rect = [0.0, 0.0, 10.0, 10.0];
        assert!(!point_within_rect(rect, 10.0, 5.0));
        assert!(!point_within_rect(rect, 5.0, 10.0));
    }

    #[test]
    fn a_degenerate_rect_never_confirms() {
        assert!(!point_within_rect([5.0, 5.0, 0.0, 0.0], 5.0, 5.0));
        assert!(!point_within_rect([5.0, 5.0, -3.0, 10.0], 5.0, 6.0));
    }
}

#[cfg(test)]
mod recording_start_guard_tests {
    use cua_driver_core::recording::RecordingSession;
    use cua_driver_core::session::fire_session_end;

    #[test]
    fn start_refuses_for_ended_session_owner() {
        // THE FIX (recording side): an in-flight start_recording owned by a
        // session that already ended would leak an ffmpeg/SCStream process owned
        // by a dead session that is never reaped. start() must refuse.
        // 録画側の回帰テスト。
        // 終了したセッションを所有者とする start_recording が処理中だった場合、
        // そのまま録画を始めると回収されない ffmpeg プロセスや SCStream が残る。
        // start() はこの要求を拒否する。
        let rec = RecordingSession::new();
        let sid = "wb-recording-ended-W4X5Y6";
        fire_session_end(sid);
        assert!(cua_driver_core::session::is_session_ended(sid));

        let dir = std::env::temp_dir().join("wb-rec-ended");
        let err = rec.start(dir.to_str().unwrap(), false, Some(sid));
        assert!(err.is_err(), "start for an ended session owner must error");
        assert!(
            !rec.current_state().enabled,
            "no recording may start for a dead session"
        );
    }

    #[test]
    fn start_succeeds_for_live_session_owner() {
        let rec = RecordingSession::new();
        let sid = "wb-recording-live-Z7A8B9";
        assert!(!cua_driver_core::session::is_session_ended(sid));
        let dir = std::env::temp_dir().join("wb-rec-live");
        // record_video=false avoids spawning ffmpeg in the test.
        // テストで ffmpeg を起動しないよう、record_video を false にする。
        let ok = rec.start(dir.to_str().unwrap(), false, Some(sid));
        assert!(ok.is_ok(), "start for a live session owner must succeed");
        assert!(rec.current_state().enabled);
        let _ = rec.stop_owner(Some(sid));
    }

    #[test]
    fn start_succeeds_for_anonymous_owner() {
        // owner = None (CLI one-shot / legacy shim) is never gated.
        // owner が None の場合（CLI の単発呼び出しや旧来の互換処理）は、セッション終了の判定で開始を止めない。
        let rec = RecordingSession::new();
        let dir = std::env::temp_dir().join("wb-rec-anon");
        let ok = rec.start(dir.to_str().unwrap(), false, None);
        assert!(ok.is_ok(), "anonymous start must never be gated");
        assert!(rec.current_state().enabled);
        let _ = rec.stop_owner(None);
    }
}

mod menu_equivalent;
