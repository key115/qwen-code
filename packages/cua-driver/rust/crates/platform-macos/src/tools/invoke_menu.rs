use async_trait::async_trait;
use core_foundation::base::{CFRelease, CFTypeRef};
use cua_driver_contract::InvokeMenuInput;
use cua_driver_core::{
    action_record::{
        ActionEffect, ActionEvidence, ActionExecutionRecord, ActionTransport, ActualDelivery,
        EvidenceKind, RequestedDelivery,
    },
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;
use std::time::Duration;

use crate::ax::bindings::{
    ax_get_window_id, copy_action_names, copy_ax_windows, copy_bool_attr, copy_children,
    copy_element_attr, copy_string_attr, kAXErrorSuccess, perform_action, set_bool_attr_true,
    AXUIElementCreateApplication, AXUIElementRef, AXUIElementSetMessagingTimeout,
};

// 【補足】このファイルの役割: MCP ツール `invoke_menu` の macOS 実装。
// ["Window", "Move & Resize", "Left"] のようなメニューの表示ラベル列（path）を受け取り、
// アプリのメニューバーを AX（Accessibility）API でたどって最後の項目を実行（AXPress 等）する。
// 処理の全体像:
// 1. 入力検証（path の正規化、pid/window_id の範囲、window_id がその pid のものか）。
// 2. focus_exact_window で指定ウィンドウを確実にキーウィンドウ・最前面にする（文脈依存メニューのため）。
// 3. invoke_path でメニューを 1 段ずつ開きながら実行する。
// 4. 元々最前面だったアプリ/ウィンドウにフォーカスを戻す。
// resolve_exact_prefix_matching は menu_equivalent.rs（hotkey のメニュー代替経路）からも再利用される。
// ツール定義（説明文・入力スキーマ）は cua_driver_contract クレートの共通契約から読み込む。
pub struct InvokeMenuTool;

// 【補足】AX API 呼び出しの応答待ち上限（秒）。応答しないアプリでツール全体が固まるのを防ぐ。
const AX_MESSAGING_TIMEOUT_SECONDS: f32 = 2.0;

unsafe fn set_messaging_timeout(element: AXUIElementRef) {
    let _ = AXUIElementSetMessagingTimeout(element, AX_MESSAGING_TIMEOUT_SECONDS);
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| {
        let contract =
            cua_driver_contract::tool_contract("invoke_menu").expect("invoke_menu contract");
        ToolDef {
            name: contract.name,
            description: contract.description,
            input_schema: contract.input_schema,
            read_only: contract.annotations.read_only,
            destructive: contract.annotations.destructive,
            idempotent: contract.annotations.idempotent,
            open_world: contract.annotations.open_world,
        }
    })
}

// 【補足】path の各要素を前後空白除去し、空要素や 1〜16 段の範囲外を拒否する。
// `collect()` で Iterator<Result<T,E>> を Result<Vec<T>,E> に変換しており、1 つでも Err があればその Err が返る。
fn normalized_path(path: Vec<String>) -> Result<Vec<String>, String> {
    if path.is_empty() || path.len() > 16 {
        return Err("invoke_menu: path must contain between 1 and 16 segments".into());
    }
    path.into_iter()
        .enumerate()
        .map(|(index, segment)| {
            let segment = segment.trim();
            if segment.is_empty() {
                Err(format!("invoke_menu: path segment {index} is empty"))
            } else {
                Ok(segment.to_owned())
            }
        })
        .collect()
}

/// Return the semantic menu children of an AX node. AppKit inserts an
/// untitled `AXMenu` container between a menu-bar/submenu item and its items;
/// callers express paths in visible labels, so that container is transparent.
///
/// AX ノードからメニュー上の子項目を取得する。AppKit はメニューバーまたは
/// サブメニューの項目と、その配下の項目の間に、名前のない `AXMenu` コンテナを挟む。
/// 呼び出し元は表示ラベルで経路を指定するので、そのコンテナは階層指定から省く。
unsafe fn semantic_children(parent: AXUIElementRef) -> Vec<AXUIElementRef> {
    let mut out = Vec::new();
    for child in copy_children(parent) {
        if copy_string_attr(child, "AXRole").as_deref() == Some("AXMenu") {
            out.extend(copy_children(child));
            CFRelease(child as CFTypeRef);
        } else {
            out.push(child);
        }
    }
    out
}

pub(super) unsafe fn resolve_exact_prefix(
    menu_bar: AXUIElementRef,
    prefix: &[String],
) -> Result<AXUIElementRef, String> {
    resolve_exact_prefix_matching(menu_bar, prefix, |_| true)
}

// 【補足】メニューバーから prefix（ラベル列）を 1 段ずつたどり、最後の要素の AX 参照を返す。
// - 各段でタイトルが完全一致する子が「ちょうど 1 つ」でなければエラー（0 件=見つからない、2 件以上=曖昧）。
//   推測で選ばないことで、同名項目の誤実行を防ぐ。
// - 最終段だけ matches_leaf（呼び出し側の追加条件。例: ショートカットが一致し有効）で絞り込む。
// - 戻り値の AX 参照は呼び出し側が CFRelease する責任を持つ（owns_current で途中の参照も解放管理している）。
pub(super) unsafe fn resolve_exact_prefix_matching(
    menu_bar: AXUIElementRef,
    prefix: &[String],
    matches_leaf: impl Fn(AXUIElementRef) -> bool,
) -> Result<AXUIElementRef, String> {
    let mut current = menu_bar;
    let mut owns_current = false;

    for (depth, segment) in prefix.iter().enumerate() {
        let children = semantic_children(current);
        if owns_current {
            CFRelease(current as CFTypeRef);
        }

        let mut matches = Vec::new();
        for child in children {
            let title = copy_string_attr(child, "AXTitle").unwrap_or_default();
            if title.trim() == segment && (depth + 1 < prefix.len() || matches_leaf(child)) {
                matches.push(child);
            } else {
                CFRelease(child as CFTypeRef);
            }
        }

        if matches.len() != 1 {
            let match_count = matches.len();
            for candidate in matches {
                CFRelease(candidate as CFTypeRef);
            }
            return Err(if match_count == 0 {
                format!("invoke_menu: path segment {depth} was not found")
            } else {
                format!("invoke_menu: path segment {depth} is ambiguous")
            });
        }
        current = matches.pop().expect("one exact match");
        owns_current = true;
    }

    if owns_current {
        Ok(current)
    } else {
        Err("invoke_menu: path is empty".into())
    }
}

// 【補足】要素がサポートする AX アクションから実行するものを優先順に選ぶ。
// 最終段は「実行」系（AXPress/AXPick/AXConfirm）、途中段は「サブメニューを開く」系（AXShowMenu/AXOpen）も許す。
// どれも無ければ None（推測で別のアクションを試さない）。
fn choose_action(actions: &[String], final_segment: bool) -> Option<&'static str> {
    let supports = |name: &str| actions.iter().any(|action| action == name);
    let order: &[&str] = if final_segment {
        &["AXPress", "AXPick", "AXConfirm"]
    } else {
        &["AXPress", "AXPick", "AXShowMenu", "AXOpen"]
    };
    order.iter().copied().find(|action| supports(action))
}

// 【補足】メニュー path を先頭から順に実行する。段ごとにメニューバーから解決し直し、
// 無効（AXEnabled=false）なら拒否、アクションを実行し、途中段の後は 80ms 待ってサブメニューの描画を待つ。
// `(|| { ... })()` は即時実行クロージャで、途中の `?` / return をクロージャ内に閉じ込め、
// どの経路でも最後に app を CFRelease できるようにしている（Java の try-finally の代わり）。
unsafe fn invoke_path(pid: i32, path: &[String]) -> Result<(), String> {
    let app = AXUIElementCreateApplication(pid);
    if app.is_null() {
        return Err("invoke_menu: target application is unavailable".into());
    }
    set_messaging_timeout(app);

    let result = (|| {
        for depth in 0..path.len() {
            // Resolve from the live app root for every hop. Opening a menu can
            // replace its AX objects and reorder unrelated snapshot indices.
            // メニューを1段たどるたびに、アプリの現在のルートから解決し直す。
            // メニューを開いた際に AX オブジェクトが置き換わったり、他の
            // スナップショットインデックスの順番が変わったりすることがあるため。
            let menu_bar = copy_element_attr(app, "AXMenuBar")
                .ok_or_else(|| "invoke_menu: target exposes no AXMenuBar".to_owned())?;
            set_messaging_timeout(menu_bar);
            let target = resolve_exact_prefix(menu_bar, &path[..=depth]);
            CFRelease(menu_bar as CFTypeRef);
            let target = target?;
            set_messaging_timeout(target);

            if copy_bool_attr(target, "AXEnabled") == Some(false) {
                CFRelease(target as CFTypeRef);
                return Err(format!("invoke_menu: path segment {depth} is disabled"));
            }
            let actions = copy_action_names(target);
            let action = choose_action(&actions, depth + 1 == path.len()).ok_or_else(|| {
                format!("invoke_menu: path segment {depth} has no usable native menu action")
            });
            let action = match action {
                Ok(action) => action,
                Err(error) => {
                    CFRelease(target as CFTypeRef);
                    return Err(error);
                }
            };
            let error = perform_action(target, action);
            CFRelease(target as CFTypeRef);
            if error != kAXErrorSuccess {
                return Err(format!(
                    "invoke_menu: native action for path segment {depth} failed with AX error {error}"
                ));
            }
            if depth + 1 != path.len() {
                std::thread::sleep(Duration::from_millis(80));
            }
        }
        Ok(())
    })();

    CFRelease(app as CFTypeRef);
    result
}

/// Make one exact application window key before resolving focus-sensitive
/// native menu state.
///
/// `SLPSSetFrontProcessWithOptions(..., kCPSNoWindows)` makes the application
/// active without broadly raising its windows. That is the right default for
/// input delivery, but it can leave the requested window non-key. macOS then
/// exposes contextual Window-menu commands (including Move & Resize) as
/// disabled even though the application itself is frontmost. Raise and mark
/// only the requested AX window, then require an exact focused-window readback
/// before menu resolution proceeds.
///
/// フォーカスに応じて変わるネイティブメニューの状態を取得する
/// 前に、アプリの指定ウィンドウだけをキーウィンドウにする。
///
/// `SLPSSetFrontProcessWithOptions(..., kCPSNoWindows)` はウィンドウをまとめて前面に
/// 出さずにアプリをアクティブにする。入力配送の既定値として適しているが、要求された
/// ウィンドウ自体はキーウィンドウにならないことがある。その場合、アプリが最前面でも
/// 「移動とサイズ変更」など「ウィンドウ」メニューの文脈依存コマンドを macOS は
/// 無効と報告する。指定した AX ウィンドウだけを前面にして必要な状態を設定し、
/// フォーカス中のウィンドウを読み戻して一致を確認してからメニューを解決する。
fn focus_exact_window(pid: i32, window_id: u32) -> Result<(), String> {
    let native_key_requested = crate::input::skylight::make_exact_window_key(pid, window_id);
    if !native_key_requested
        && crate::apps::frontmost_pid() != Some(pid)
        && !crate::apps::activate_pid(pid)
    {
        return Err("invoke_menu: target application could not be activated".into());
    }
    if !native_key_requested {
        std::thread::sleep(Duration::from_millis(120));
    }

    unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            return Err("invoke_menu: target application is unavailable".into());
        }
        set_messaging_timeout(app);

        let mut target = None;
        for window in copy_ax_windows(app) {
            if target.is_none() && ax_get_window_id(window) == Some(window_id) {
                target = Some(window);
            } else {
                CFRelease(window as CFTypeRef);
            }
        }
        CFRelease(app as CFTypeRef);

        let Some(target) = target else {
            return Err("invoke_menu: target accessibility window is unavailable".into());
        };
        set_messaging_timeout(target);

        // SkyLight has requested native key status for this exact window. AX
        // raise/main/focus completes the corresponding visible and semantic
        // state; these writes remain best-effort for applications that expose
        // only a subset of the attributes.
        // SkyLight がこの指定ウィンドウをネイティブのキーウィンドウにするよう要求済み。
        // AX の raise／main／focus で、画面上の状態と AX 上の状態も揃える。
        // 一部の属性しか公開しないアプリもあるので、設定可能なものだけ反映する。
        let _ = perform_action(target, "AXRaise");
        let _ = set_bool_attr_true(target, "AXMain");
        let _ = set_bool_attr_true(target, "AXFocused");
        CFRelease(target as CFTypeRef);
    }

    // AXFocusedWindow can lead AppKit's native `isKeyWindow` state while the
    // WindowServer activation is still settling. Menu validation observes the
    // latter. Require the exact app/window pair to remain stable briefly so a
    // loaded desktop cannot expose a transiently disabled contextual item.
    // WindowServer のアクティブ化が落ち着くまでの間、AXFocusedWindow は AppKit の
    // ネイティブな `isKeyWindow` 状態より先に変わる場合がある。メニューの有効性を
    // 決めるのは後者。負荷の高いデスクトップで一時的に無効な文脈依存項目を
    // 取得しないよう、対象アプリとウィンドウの組が短時間安定することを確認する。
    let deadline = std::time::Instant::now() + Duration::from_millis(800);
    let mut stable_since = None;
    loop {
        let now = std::time::Instant::now();
        if exact_window_is_ready(
            crate::apps::frontmost_pid(),
            pid,
            crate::ax::bindings::focused_window_id_of_pid(pid),
            window_id,
        ) {
            let since = stable_since.get_or_insert(now);
            if now.duration_since(*since) >= Duration::from_millis(120) {
                return Ok(());
            }
        } else {
            stable_since = None;
        }
        if now >= deadline {
            return Err(format!(
                "invoke_menu: target window {window_id} did not become stably key and frontmost"
            ));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

// 【補足】「最前面アプリが対象 pid」かつ「そのアプリのフォーカスウィンドウが対象 window_id」なら true。
// focus_exact_window の安定待ちループで、120ms 連続で true が続くかを判定するのに使う。
fn exact_window_is_ready(
    frontmost_pid: Option<i32>,
    target_pid: i32,
    focused_window_id: Option<u32>,
    target_window_id: u32,
) -> bool {
    frontmost_pid == Some(target_pid) && focused_window_id == Some(target_window_id)
}

// 【補足】invoke_menu の失敗はすべて status="refused"・code="menu_path_unavailable" の構造化拒否として返す。
fn refusal(message: String) -> ToolResult {
    ToolResult::error(message.clone()).with_structured(serde_json::json!({
        "status": "refused",
        "refusal": { "code": "menu_path_unavailable", "message": message }
    }))
}

#[async_trait]
impl Tool for InvokeMenuTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let input: InvokeMenuInput =
            match cua_driver_core::tool_args::parse_typed_input("invoke_menu", args) {
                Ok(input) => input,
                Err(result) => return result,
            };
        let path = match normalized_path(input.path) {
            Ok(path) => path,
            Err(error) => return refusal(error),
        };
        let pid = match i32::try_from(input.pid) {
            Ok(pid) => pid,
            Err(_) => return refusal("invoke_menu: pid is out of range".into()),
        };
        let window_id = match u32::try_from(input.window_id) {
            Ok(window_id) => window_id,
            Err(_) => return refusal("invoke_menu: window_id is out of range".into()),
        };
        if !crate::windows::all_windows()
            .iter()
            .any(|window| window.pid == pid && window.window_id == window_id)
        {
            return refusal("invoke_menu: window_id does not belong to pid".into());
        }

        // 【補足】フォーカス操作・AX 呼び出し・sleep を含む同期処理なので spawn_blocking で実行する。
        // 実行前の最前面アプリとそのウィンドウを記録しておき、成否にかかわらず最後に元へ戻す。
        let outcome = tokio::task::spawn_blocking(move || {
            let prior_frontmost = crate::apps::frontmost_pid();
            let prior_frontmost_window =
                prior_frontmost.and_then(crate::ax::bindings::focused_window_id_of_pid);
            let needs_activation = prior_frontmost != Some(pid);

            let result = focus_exact_window(pid, window_id)
                .and_then(|()| unsafe { invoke_path(pid, &path) });

            // Restore the exact prior key window when one was observable,
            // including across applications. Falling back to app activation
            // preserves the previous behavior for apps without an AX window.
            // 以前のキーウィンドウを観測できた場合は、アプリをまたいだ場合も
            // そのウィンドウ自体を復元する。AX ウィンドウを持たないアプリは
            // 従来どおり、アプリのアクティブ化にフォールバックする。
            if let Some(prior_pid) = prior_frontmost {
                let already_restored =
                    prior_pid == pid && prior_frontmost_window == Some(window_id);
                if !already_restored {
                    let restored_exact = prior_frontmost_window.is_some_and(|prior_window_id| {
                        focus_exact_window(prior_pid, prior_window_id).is_ok()
                    });
                    if needs_activation && !restored_exact {
                        let _ = crate::apps::activate_pid(prior_pid);
                    }
                }
            }
            result
        })
        .await;

        match outcome {
            // 【補足】外側の Ok/Err は spawn_blocking のスレッド結果、内側は invoke_path の結果。
            // 成功しても「コマンドの効果」は確認できないため ActionEffect::Unverifiable として記録し、
            // LLM には新しい状態を取得して効果を確認するよう促している。
            Ok(Ok(())) => ToolResult::text(
                "Resolved the live native menu path and dispatched its final accessibility action; verify the command's semantic effect from fresh state.",
            )
            .with_action_record(
                ActionExecutionRecord::builder(
                    ActionEffect::Unverifiable,
                    ActionTransport::MacosAxAction,
                    RequestedDelivery::Foreground,
                )
                .actual_delivery(ActualDelivery::Foreground)
                .evidence(ActionEvidence {
                    kind: EvidenceKind::NativeApiResult,
                    detail: "Every menu hop resolved uniquely and AX accepted the final action".into(),
                })
                .build()
                .expect("invoke_menu record is valid"),
            ),
            Ok(Err(error)) => refusal(error),
            Err(error) => refusal(format!("invoke_menu: blocking task failed: {error}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト: path の前後空白は除去され、空白だけの段は拒否されること。
    #[test]
    fn path_normalization_rejects_empty_segments() {
        assert_eq!(
            normalized_path(vec![" Window ".into(), " Left ".into()]).unwrap(),
            vec!["Window", "Left"]
        );
        assert!(normalized_path(vec!["Window".into(), "  ".into()]).is_err());
    }

    // 【補足】テスト: AXPress が優先されること、最終段では AXShowMenu（メニューを開くだけ）を実行扱いにしないこと。
    #[test]
    fn action_selection_is_explicit_and_ordered() {
        let actions = vec!["AXShowMenu".into(), "AXPress".into()];
        assert_eq!(choose_action(&actions, false), Some("AXPress"));
        assert_eq!(choose_action(&actions, true), Some("AXPress"));
        assert_eq!(choose_action(&["AXShowMenu".into()], true), None);
    }

    // 【補足】テスト: 最前面アプリとフォーカスウィンドウの両方が一致した場合だけ準備完了とみなすこと。
    #[test]
    fn menu_focus_requires_the_exact_frontmost_app_and_window() {
        assert!(exact_window_is_ready(Some(7), 7, Some(42), 42));
        assert!(!exact_window_is_ready(Some(8), 7, Some(42), 42));
        assert!(!exact_window_is_ready(Some(7), 7, Some(41), 42));
        assert!(!exact_window_is_ready(Some(7), 7, None, 42));
    }
}
