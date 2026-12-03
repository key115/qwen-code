//! Fresh exact-target acquisition for background input decisions.
//!
//! Gathers the facts [`cua_driver_core::background_input`] needs about one
//! requested `(pid, CGWindowID)` immediately before a background mutation:
//! WindowServer ownership, fresh `AXWindows` membership (mapped through
//! `_AXUIElementGetWindow`), minimized/hidden state, competing same-pid AX
//! top-level keyboard destinations, and addressed-element ancestry. All reads are
//! bounded and fail closed — an unreadable fact never unlocks a route.
//!
//! バックグラウンド入力の可否を決める直前に、指定された対象を正確に特定する。
//!
//! バックグラウンドで状態を変更する直前に、要求された `(pid, CGWindowID)` について
//! [`cua_driver_core::background_input`] が必要とする情報を読み直す。WindowServer 上の所有者、
//! `_AXUIElementGetWindow` で対応付けた最新の `AXWindows` への所属、最小化／非表示状態、
//! 同じ PID 内でキーボードの入力先になり得る別のトップレベル AX 要素、指定要素の祖先を
//! 確認する。読み取りには上限を設け、確認できない情報があればその経路を許可しない。

// 【補足】このファイルの役割: 「ユーザーの前面操作を奪わずに、背後のウィンドウへ入力（キー・クリック・
// 値の設定）を送ってよいか」を判断するための事実（BackgroundTargetFacts）を、操作の直前に集める。
// 判断そのものは cua-driver-core の background_input::decide_background_input() が行い、
// ここは macOS の AX / WindowServer から事実を読むだけ（判断と観測の分離）。
// 主な呼び出し元: tools/mod.rs（各ツールの共通前処理）、input/skylight.rs（キー送信前の検証）、
// tools/paste.rs・select_text.rs・hotkey.rs・drag.rs。
// 原則は fail closed（確認できないことは「安全でない」とみなす）。誤ったウィンドウへ文字を
// 打ち込むことは、操作を拒否するよりはるかに害が大きいため。

use core_foundation::base::{CFEqual, CFRelease, CFRetain, CFTypeRef};
use cua_driver_core::background_input::{
    BackgroundTargetFacts, ElementAncestry, WindowServerOwnership,
};
use std::collections::HashSet;
use std::time::{Duration, Instant};

use super::bindings::{
    _AXUIElementGetWindow, ax_get_window_id, copy_ax_windows_with_status, copy_bool_attr,
    copy_bool_attr_with_status, copy_children_with_status, copy_element_attr,
    copy_remote_window_for_id, copy_string_attr, focused_element_of_pid, kAXErrorSuccess,
    AXUIElementCreateApplication, AXUIElementGetPid, AXUIElementRef,
    AXUIElementSetMessagingTimeout,
};
use super::tree::AXIdentity;
use crate::windows::{all_windows, resolve_window_owner, WindowOwner};

/// Bounded `AXParent` ascent to the nearest window or sheet.
///
/// `AXParent` の親を上限付きでたどり、最も近いウィンドウかシートを探す。
const MAX_ANCESTRY_DEPTH: usize = 40;

/// Resolve the CGWindowID of the top-level AX window that owns `element`.
///
/// Prefers the nearest `AXWindow`/`AXSheet` ancestor. Hosted save-panel controls
/// can map to an internal native window instead of their enclosing sheet.
/// `None` means ancestry could not be proven — callers must
/// treat that as "not the requested window", never as a wildcard.
///
/// # Safety
///
/// `element` must be a valid `AXUIElementRef` for the duration of the call.
///
/// `element` が属するトップレベルの AX ウィンドウの CGWindowID を求める。
///
/// 最も近い `AXWindow` または `AXSheet` の祖先を優先する。別プロセスでホストする
/// 保存パネルのコントロールは、囲んでいるシートではなく内部のネイティブウィンドウに
/// 対応する場合がある。`None` は祖先を確認できなかったことを示す。呼び出し元は
/// 「要求されたウィンドウに該当しない」と扱い、どのウィンドウにも一致させてはならない。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` でなければならない。
pub unsafe fn element_window_id(element: AXUIElementRef) -> Option<u32> {
    // 【補足】手順:
    // 1. element から AXParent を最大 40 階層たどり、AXWindow / AXSheet に着いたらその ID を返す
    //    （AXApplication に着いた・ロール不明なら打ち切り）
    // 2. 見つからなければ非公開 API の _AXUIElementGetWindow で直接ウィンドウ ID を聞く
    // 3. それも駄目なら AXWindow 属性からウィンドウを取得して ID を得る
    // owned は「current が自分で参照を保持した要素か」を表す。最初の element は呼び出し元の所有なので
    // 解放してはいけない、という区別のためのフラグ。
    let _ = AXUIElementSetMessagingTimeout(element, 0.1);
    let mut current: AXUIElementRef = element;
    let mut owned = false;
    for _ in 0..MAX_ANCESTRY_DEPTH {
        let _ = AXUIElementSetMessagingTimeout(current, 0.1);
        match copy_string_attr(current, "AXRole").as_deref() {
            Some("AXWindow") | Some("AXSheet") => {
                let resolved = ax_get_window_id(current);
                if owned {
                    CFRelease(current as CFTypeRef);
                }
                return resolved;
            }
            Some("AXApplication") | None => break,
            _ => {}
        }
        let parent = copy_element_attr(current, "AXParent");
        if owned {
            CFRelease(current as CFTypeRef);
            owned = false;
        }
        match parent {
            Some(parent) => {
                current = parent;
                owned = true;
            }
            None => break,
        }
    }
    if owned {
        CFRelease(current as CFTypeRef);
    }
    let mut window_id = 0;
    if _AXUIElementGetWindow(element, &mut window_id) == kAXErrorSuccess && window_id != 0 {
        return Some(window_id);
    }
    let window = copy_element_attr(element, "AXWindow")?;
    let window_id = ax_get_window_id(window);
    CFRelease(window as CFTypeRef);
    window_id
}

// 【補足】element が「対象アプリのメニュー（メニューバー項目・メニュー項目・メニュー）」であり、
// かつ対象ウィンドウがフォーカス中であるかを判定する。メニューはウィンドウの子孫ではないので、
// ウィンドウ所属の判定（element_window_id）では証明できない。そこで次のどちらかで所属を確認する:
// 1. menu.rs が追跡している「今開いているポップアップメニュー」の内側にある
// 2. AXParent をたどるとアプリのメニューバー（AXMenuBar）に到達する
unsafe fn is_app_menu(
    element: AXUIElementRef,
    app: AXUIElementRef,
    pid: i32,
    window_id: u32,
) -> bool {
    let mut owner = 0;
    if AXUIElementGetPid(element, &mut owner) != kAXErrorSuccess
        || owner != pid
        || !matches!(
            copy_string_attr(element, "AXRole").as_deref(),
            Some("AXMenuBarItem" | "AXMenuItem" | "AXMenu")
        )
        || super::bindings::focused_window_id_of_pid(pid) != Some(window_id)
    {
        return false;
    }
    if super::menu::contains(pid, element) {
        return true;
    }
    let Some(bar) = copy_element_attr(app, "AXMenuBar") else {
        return false;
    };
    let _ = AXUIElementSetMessagingTimeout(bar, 0.1);
    let valid_bar = AXUIElementGetPid(bar, &mut owner) == kAXErrorSuccess
        && owner == pid
        && copy_string_attr(bar, "AXRole").as_deref() == Some("AXMenuBar");
    CFRetain(element as CFTypeRef);
    let mut current = element;
    let mut matched = false;
    if valid_bar {
        for _ in 0..MAX_ANCESTRY_DEPTH {
            let _ = AXUIElementSetMessagingTimeout(current, 0.1);
            if CFEqual(current as CFTypeRef, bar as CFTypeRef) != 0 {
                matched = true;
                break;
            }
            let Some(parent) = copy_element_attr(current, "AXParent") else {
                break;
            };
            CFRelease(current as CFTypeRef);
            current = parent;
        }
    }
    CFRelease(current as CFTypeRef);
    CFRelease(bar as CFTypeRef);
    matched
}

/// The process's focused AX element, but only when it provably belongs to the
/// requested window. Returns a retained element the caller must release.
///
/// This is the only focused-element reader background window-scoped keyboard
/// paths may use: a PID-global focused element can belong to a sibling window,
/// and sibling state must never address or confirm the requested target.
///
/// # Safety
///
/// Caller must `CFRelease` the returned element.
///
/// プロセス内でフォーカスされた AX 要素が、要求されたウィンドウに属すると
/// 確認できた場合だけ返す。保持した要素を返すので、呼び出し元が参照を解放する。
///
/// バックグラウンドでウィンドウを指定してキーボード入力するとき、
/// フォーカス中の要素を調べるにはこの関数を使う。プロセス全体の
/// フォーカスは同じ PID の別ウィンドウを指すことがある。そのウィンドウの
/// 状態を使って、要求された入力先を決定したり検証したりしてはならない。
///
/// 返された要素は呼び出し元が `CFRelease` する。
pub unsafe fn focused_element_in_window(pid: i32, window_id: u32) -> Option<AXUIElementRef> {
    let Some(element) = focused_element_of_pid(pid) else {
        return focused_text_descendant(pid, window_id);
    };
    if element_window_id(element) == Some(window_id) {
        // Some apps report an unfocused container above the actual text focus.
        // 一部のアプリは、実際にテキスト入力を受け取る要素
        // より上位の、フォーカスされていないコンテナを返す。
        if copy_string_attr(element, "AXRole").as_deref() == Some("AXGroup")
            && copy_bool_attr(element, "AXFocused") == Some(false)
        {
            CFRelease(element as CFTypeRef);
            return focused_text_descendant(pid, window_id);
        }
        Some(element)
    } else {
        CFRelease(element as CFTypeRef);
        None
    }
}

/// Resolve a ViewBridge keyboard receiver without changing the logical window target.
///
/// 論理的な対象ウィンドウを維持したまま、ViewBridge のキーボード入力先を特定する。
// 【補足】キー入力を実際に受け取るプロセスの PID を返す。通常は対象アプリの PID そのものだが、
// 「開く」「保存」パネルなどは ViewBridge という仕組みで別プロセス（補助プロセス）が描画・入力処理を
// 担当しているため、キーイベントはそちらの PID に送る必要がある。
// 厳しい条件（フォーカス中・同一ウィンドウ・同一要素・補助プロセスとして稼働中）をすべて満たすときだけ
// 補助プロセスの PID を返し、条件が崩れた場合はエラーにする。呼び出し元: tools/hotkey.rs。
pub(crate) unsafe fn keyboard_recipient_pid(
    pid: i32,
    window_id: Option<u32>,
    explicit_element: Option<usize>,
) -> anyhow::Result<i32> {
    use objc2_app_kit::{NSApplicationActivationPolicy, NSRunningApplication};

    let Some(wid) = window_id else {
        return Ok(pid);
    };
    let element = match explicit_element {
        Some(ptr) => AXIdentity::retained(ptr as AXUIElementRef),
        None => {
            let Some(ptr) = focused_element_in_window(pid, wid) else {
                return Ok(pid);
            };
            let element = AXIdentity::retained(ptr);
            CFRelease(ptr as CFTypeRef);
            element
        }
    };
    let ptr = element.as_ptr() as AXUIElementRef;
    let _ = AXUIElementSetMessagingTimeout(ptr, 0.1);
    let Some(actual_pid) = super::bindings::actual_pid_of_element(ptr)
        .map_err(|error| anyhow::anyhow!("keyboard receiver query failed: {error}"))?
    else {
        return Ok(pid);
    };
    if actual_pid == pid {
        return Ok(pid);
    }

    // Open/Save fields can expose the app PID while their key events belong to
    // an auxiliary process. Admit only the same focused, exact-window AX object.
    // 「開く」「保存」パネルのフィールドが示す PID はアプリのものでも、
    // そのキーイベントは補助プロセスが扱う場合がある。フォーカスされた
    // 同一の AX オブジェクトが、指定のウィンドウに属する場合に限り受け付ける。
    let mut owner = 0;
    let focused = focused_element_in_window(pid, wid).map(|focused| {
        let same = CFEqual(focused as CFTypeRef, ptr as CFTypeRef) != 0;
        CFRelease(focused as CFTypeRef);
        same
    });
    if AXUIElementGetPid(ptr, &mut owner) != kAXErrorSuccess
        || owner != pid
        || element_window_id(ptr) != Some(wid)
        || copy_bool_attr(ptr, "AXFocused") != Some(true)
        || focused != Some(true)
        || !crate::windows::window_info_by_id(wid).is_some_and(|window| window.pid == pid)
    {
        anyhow::bail!("keyboard receiver no longer belongs to the focused target window");
    }
    let auxiliary = NSRunningApplication::runningApplicationWithProcessIdentifier(actual_pid)
        .is_some_and(|app| {
            !app.isTerminated()
                && app.isFinishedLaunching()
                && app.activationPolicy() == NSApplicationActivationPolicy::Prohibited
        });
    if !auxiliary {
        anyhow::bail!("keyboard receiver is not a live auxiliary process");
    }
    Ok(actual_pid)
}

// WKWebView can expose AXFocused on its input while the application's
// AXFocusedUIElement is empty. Never infer focus from a cached observation.
// WKWebView では、入力欄が AXFocused を公開していても、アプリの AXFocusedUIElement が
// 空のことがある。過去のキャッシュを使って現在のフォーカスを推測してはならない。
unsafe fn focused_text_descendant(pid: i32, window_id: u32) -> Option<AXUIElementRef> {
    // 【補足】フォーカス中のウィンドウから AX ツリーを深さ優先で探索し、AXFocused が true の
    // テキスト入力系要素（AXTextField / AXTextArea / AXSearchField / AXComboBox）を 1 つだけ探す。
    // - 制限: 300ms・最大 256 要素・深さ 40。超えたら None（確認できない＝使わない）
    // - フォーカス中の入力欄が 2 つ以上見つかったら曖昧なので None
    // - 見つかった後、もう一度ウィンドウのフォーカスと要素の所属を確認し直す（探索中の変化への備え）
    // AXIdentity は参照を保持した要素のラッパーで、visited（HashSet）で同じ要素の再訪を防ぐのに使う。
    let deadline = Instant::now() + Duration::from_millis(300);
    let app = AXUIElementCreateApplication(pid);
    if app.is_null() {
        return None;
    }
    let _ = AXUIElementSetMessagingTimeout(app, 0.05);
    let root = copy_element_attr(app, "AXFocusedWindow");
    CFRelease(app as CFTypeRef);
    let root = root?;
    let identity = AXIdentity::retained(root);
    CFRelease(root as CFTypeRef);
    if ax_get_window_id(root) != Some(window_id) {
        return None;
    }
    let mut pending = vec![(identity, 0)];
    let mut visited = HashSet::new();
    let mut focused: Option<AXIdentity> = None;
    while let Some((identity, depth)) = pending.pop() {
        if !visited.insert(identity.clone()) {
            continue;
        }
        if visited.len() > 256 || Instant::now() >= deadline {
            return None;
        }
        let element = identity.as_ptr() as AXUIElementRef;
        let timeout = deadline
            .saturating_duration_since(Instant::now())
            .as_secs_f32()
            .clamp(0.001, 0.025);
        let _ = AXUIElementSetMessagingTimeout(element, timeout);
        let mut owner = 0;
        if AXUIElementGetPid(element, &mut owner) != kAXErrorSuccess || owner <= 0 {
            return None;
        }
        let focus = copy_bool_attr_with_status(element, "AXFocused");
        if !focus.complete {
            return None;
        }
        if focus.value == Some(true)
            && matches!(
                copy_string_attr(element, "AXRole").as_deref(),
                Some("AXTextField" | "AXTextArea" | "AXSearchField" | "AXComboBox")
            )
        {
            // A window can contain remote helper containers. Only the final
            // editable destination must belong to this process and window.
            // ウィンドウには別プロセスの補助コンテナが含まれる場合がある。このプロセスと
            // ウィンドウへの所属を求めるのは、入力を最終的に受け取る編集可能な要素だけ。
            if owner != pid || focused.is_some() || element_window_id(element) != Some(window_id) {
                return None;
            }
            focused = Some(identity.clone());
        }
        let children = copy_children_with_status(element);
        let children_owned: Vec<_> = children
            .elements
            .into_iter()
            .map(|child| {
                let identity = AXIdentity::retained(child);
                CFRelease(child as CFTypeRef);
                identity
            })
            .collect();
        if !children.complete
            || (depth >= MAX_ANCESTRY_DEPTH && !children_owned.is_empty())
            || pending.len() + children_owned.len() + visited.len() > 256
        {
            return None;
        }
        pending.extend(children_owned.into_iter().map(|child| (child, depth + 1)));
    }
    let focused = focused?;
    let element = focused.as_ptr() as AXUIElementRef;
    if Instant::now() >= deadline
        || super::bindings::focused_window_id_of_pid(pid) != Some(window_id)
        || copy_bool_attr(element, "AXFocused") != Some(true)
        || element_window_id(element) != Some(window_id)
    {
        return None;
    }
    CFRetain(element as CFTypeRef);
    Some(element)
}

// 【補足】プロセスのフォーカス中ウィンドウが対象ウィンドウで、その中にフォーカス中の要素があるか。
fn keyboard_focus_matches_target(pid: i32, window_id: u32) -> bool {
    if super::bindings::focused_window_id_of_pid(pid) != Some(window_id) {
        return false;
    }
    unsafe {
        let Some(element) = focused_element_in_window(pid, window_id) else {
            return false;
        };
        let focused = copy_bool_attr(element, "AXFocused") == Some(true);
        CFRelease(element as CFTypeRef);
        focused
    }
}

// 【補足】キー入力を送る直前の検証。事実を集めて core の判断関数に渡し、Execute なら Ok、
// Refuse なら理由付きのエラーにする。呼び出し元: input/skylight.rs のバックグラウンドキー送信。
pub(crate) fn validate_keyboard_target(pid: i32, window_id: u32) -> anyhow::Result<()> {
    use cua_driver_core::background_input::{
        decide_background_input, BackgroundAction, BackgroundInputDecision, ExactWindowTarget,
    };
    match decide_background_input(
        ExactWindowTarget { pid, window_id },
        &gather_background_facts(pid, window_id, None),
        BackgroundAction::GenericKey,
    ) {
        BackgroundInputDecision::Execute { .. } => Ok(()),
        BackgroundInputDecision::Refuse(refusal) => {
            anyhow::bail!("{}: {}", refusal.code, refusal.reason)
        }
    }
}

/// One fresh AX window or attached sheet: its mapped ID and minimized state.
/// `minimized: None` means the attribute could not be read — unknown, not
/// "not minimized".
///
/// 今回取得した AX ウィンドウまたは付属シートの ID と最小化状態。`minimized: None` は
/// 属性を読み取れず状態が不明であることを示す。最小化されていないとは判断できない。
struct AxWindowRecord {
    window_id: u32,
    minimized: Option<bool>,
}

// 【補足】シート（ウィンドウに付属するダイアログ）を記録に追加してよいかを判定する。
// シート ID とルートウィンドウ ID が両方分かり、シートがまだ記録になく、ルートが記録済みのときだけ追加する。
fn attached_sheet_record(
    window_id: Option<u32>,
    root_window_id: Option<u32>,
    records: &[AxWindowRecord],
) -> Option<AxWindowRecord> {
    let window_id = window_id?;
    let root_window_id = root_window_id?;
    if records.iter().any(|record| record.window_id == window_id) {
        return None;
    }
    let root = records
        .iter()
        .find(|record| record.window_id == root_window_id)?;
    Some(AxWindowRecord {
        window_id,
        // Attached sheets minimize with their proven root window.
        // 付属シートは、所属を確認できたルートウィンドウとともに最小化される。
        minimized: root.minimized,
    })
}

/// Map fresh AXWindows, proven sheets, and an exactly recovered remote window.
/// An unmapped window or incomplete attachment discovery cannot unlock input.
///
/// 今回取得した AXWindows、付属が確認できたシート、正確に
/// 特定できたリモートウィンドウを対応付ける。ウィンドウを
/// 対応付けられない場合や付属関係の探索が不完全な場合は入力を許可しない。
unsafe fn ax_window_records(
    app: AXUIElementRef,
    pid: i32,
    target_window_id: u32,
) -> Vec<AxWindowRecord> {
    // 【補足】手順:
    // 1. AXWindows の各ウィンドウの ID と最小化状態を記録する
    // 2. 対象 ID が見つからず、一覧の取得が完全なら、付属シートも調べて記録に加える
    // 3. それでも見つからず、すべてのウィンドウ・シートを ID に対応付けられた場合に限り、
    //    別プロセスでホストされるリモートウィンドウを対象 ID で直接探す
    //    （一部でも対応付けに失敗していれば、取りこぼしの可能性があるので推測で補わない）
    let windows_read = copy_ax_windows_with_status(app);
    let windows = windows_read.elements;
    let mut records: Vec<_> = windows
        .iter()
        .filter_map(|&window| {
            ax_get_window_id(window).map(|window_id| AxWindowRecord {
                window_id,
                minimized: copy_bool_attr(window, "AXMinimized"),
            })
        })
        .collect();
    let all_windows_mapped = records.len() == windows.len();
    if windows_read.complete
        && !records
            .iter()
            .any(|record| record.window_id == target_window_id)
    {
        let (sheets, complete) = super::sheets::copy_attached_sheets(&windows);
        if complete {
            let all_sheets_mapped = sheets.iter().all(|sheet| {
                sheet.window_id.is_some()
                    && sheet.root_window_id.is_some_and(|root_id| {
                        records.iter().any(|record| record.window_id == root_id)
                    })
            });
            for sheet in sheets {
                if let Some(record) =
                    attached_sheet_record(sheet.window_id, sheet.root_window_id, &records)
                {
                    records.push(record);
                }
            }
            if all_windows_mapped
                && all_sheets_mapped
                && !records
                    .iter()
                    .any(|record| record.window_id == target_window_id)
            {
                if let Some(window) = copy_remote_window_for_id(pid, target_window_id, None) {
                    let _ = AXUIElementSetMessagingTimeout(window, 0.1);
                    records.push(AxWindowRecord {
                        window_id: target_window_id,
                        minimized: copy_bool_attr(window, "AXMinimized"),
                    });
                    CFRelease(window as CFTypeRef);
                }
            }
        }
    }
    for window in windows {
        CFRelease(window as CFTypeRef);
    }
    records
}

/// Count independently AX-mapped, non-minimized sibling top-level windows.
///
/// WindowServer may expose several layer-0 compositor surfaces for one native
/// Electron, Tauri, or WebKit window. A raw same-pid CGWindow row is therefore
/// not enough to prove another process-scoped keyboard destination. Requiring a
/// fresh `AXWindows` mapping preserves the fail-closed two-window guard while
/// ignoring render surfaces that cannot independently become the AX key window.
///
/// 同じ階層にあるトップレベルウィンドウのうち、AX が
/// 独立して対応付けた、最小化されていないものを数える。
///
/// Electron、Tauri、WebKit のネイティブウィンドウ1つに、WindowServer が
/// レイヤー 0 の合成用サーフェスを複数公開することがある。このため、
/// 同じ PID の CGWindow が別に1行あるだけでは、別のキーボード入力先の存在を
/// 示さない。`AXWindows` を改めて対応付けることで、2つのウィンドウがある場合の
/// 保護を維持し、単独では AX のキーウィンドウになれない描画サーフェスを除外する。
fn count_competing_keyboard_destinations(
    pid: i32,
    target_window_id: u32,
    window_server_rows: impl IntoIterator<Item = (i32, u32)>,
    ax_records: &[AxWindowRecord],
) -> usize {
    window_server_rows
        .into_iter()
        .filter(|(owner_pid, window_id)| {
            *owner_pid == pid
                && *window_id != target_window_id
                && ax_records
                    .iter()
                    .any(|record| record.window_id == *window_id && record.minimized != Some(true))
        })
        .count()
}

/// Gather fresh background-input facts for one `(pid, window_id)` target.
///
/// `element_ptr` is an optional retained `AXUIElementRef` (as `usize`) for an
/// explicitly addressed element; the caller must keep it retained for the
/// duration of this call. Blocking: performs one CGWindowList enumeration and
/// bounded AX reads. Call from a blocking context immediately before deciding.
///
/// 指定された1つの `(pid, window_id)` について、
/// バックグラウンド入力の可否を判断するため最新の情報を集める。
///
/// `element_ptr` は明示的に指定した要素を指す、保持済みの `AXUIElementRef`（`usize` として
/// 渡す）で、省略できる。指定した場合は呼び出し中、参照を保持し続けること。
/// CGWindowList の列挙を1回と、上限付き AX 読み取りを行う同期処理なので、
/// 可否を決める直前にブロッキング可能なコンテキストから呼び出す。
pub fn gather_background_facts(
    pid: i32,
    window_id: u32,
    element_ptr: Option<usize>,
) -> BackgroundTargetFacts {
    // 【補足】集める事実:
    // - window_server: WindowServer 上でそのウィンドウを所有するのが同じ PID か
    // - ax_window_present / target_minimized: AX 上に対象ウィンドウがあるか、最小化されているか
    // - app_hidden: アプリ全体が非表示（Cmd+H）か
    // - competing_keyboard_destinations: キー入力先になり得る同じ PID の別ウィンドウの数
    // - keyboard_focus_matches_target: アプリ内のキーボードフォーカスが対象ウィンドウにあるか
    // - element: 指定要素が対象ウィンドウの子孫か／アプリメニューか／外か／不明か
    let window_server = match resolve_window_owner(pid, window_id) {
        WindowOwner::SamePid => WindowServerOwnership::SamePid,
        WindowOwner::Unknown => WindowServerOwnership::NotFound,
        WindowOwner::ForeignPid { owner_pid, .. } => {
            WindowServerOwnership::ForeignPid { owner_pid }
        }
    };

    // SAFETY: the application element is created and released here; window
    // elements are released inside ax_window_records; the caller guarantees
    // element_ptr stays retained.
    // アプリケーション要素はここで作成・解放し、ウィンドウ要素は ax_window_records 内で
    // 解放する。element_ptr が保持され続けることは呼び出し元が保証する。
    let (records, app_hidden, element) = unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            (
                Vec::new(),
                None,
                element_ptr.map(|_| ElementAncestry::Unproven),
            )
        } else {
            let _ = AXUIElementSetMessagingTimeout(app, 0.1);
            // Electron/Chromium apps may need per-process-lifetime enablement
            // before their AX windows and subtrees are materialized.
            // Electron や Chromium のアプリでは AX ウィンドウや部分ツリーが現れるまでに、
            // プロセスの起動ごとにアクセシビリティを有効にする必要がある場合がある。
            super::enablement::ensure_chromium_ax_enabled(pid, app, None);
            let records = ax_window_records(app, pid, window_id);
            let app_hidden = copy_bool_attr(app, "AXHidden");
            let element = element_ptr.map(|ptr| match element_window_id(ptr as AXUIElementRef) {
                Some(id) if id == window_id => ElementAncestry::ProvenDescendant,
                _ if is_app_menu(ptr as AXUIElementRef, app, pid, window_id) => {
                    ElementAncestry::ProvenAppMenu
                }
                Some(_) => ElementAncestry::OutsideTargetWindow,
                None => ElementAncestry::Unproven,
            });
            CFRelease(app as CFTypeRef);
            (records, app_hidden, element)
        }
    };

    let target = records.iter().find(|record| record.window_id == window_id);
    let competing_keyboard_destinations = count_competing_keyboard_destinations(
        pid,
        window_id,
        all_windows()
            .iter()
            .map(|window| (window.pid, window.window_id)),
        &records,
    );

    BackgroundTargetFacts {
        window_server,
        ax_window_present: target.is_some(),
        target_minimized: target.and_then(|record| record.minimized),
        app_hidden,
        competing_keyboard_destinations,
        keyboard_focus_matches_target: keyboard_focus_matches_target(pid, window_id),
        element: element.unwrap_or(ElementAncestry::NotAddressed),
    }
}

#[cfg(test)]
mod tests {
    use super::{attached_sheet_record, count_competing_keyboard_destinations, AxWindowRecord};

    // 【補足】ウィンドウ指定がない場合は、要素（ここでは無効なポインタ）を一切参照せず元の PID を返すことを確認する。
    #[test]
    fn windowless_keyboard_delivery_does_not_follow_an_unbound_element() {
        assert_eq!(
            unsafe { super::keyboard_recipient_pid(42, None, Some(usize::MAX)) }.unwrap(),
            42
        );
    }

    // 【補足】テスト用に AxWindowRecord を簡単に作るヘルパー。
    fn ax_window(window_id: u32, minimized: Option<bool>) -> AxWindowRecord {
        AxWindowRecord {
            window_id,
            minimized,
        }
    }

    // 【補足】シートの最小化状態は、ルートウィンドウの値（true / false / 不明）をそのまま引き継ぐことを確認する。
    #[test]
    fn mapped_sheet_inherits_only_its_proven_roots_minimized_state() {
        for minimized in [Some(false), Some(true), None] {
            let records = [ax_window(10, minimized), ax_window(20, Some(false))];
            let sheet = attached_sheet_record(Some(11), Some(10), &records).unwrap();
            assert_eq!(sheet.window_id, 11);
            assert_eq!(sheet.minimized, minimized);
        }
    }

    // 【補足】シート ID 不明・ルート ID 不明・ルートが記録にない・既存 ID と重複、のいずれでも追加されないことを確認する。
    #[test]
    fn unmapped_or_duplicate_sheet_cannot_add_a_target() {
        let records = [ax_window(10, Some(false))];
        for (window, root) in [
            (None, Some(10)),
            (Some(11), None),
            (Some(11), Some(99)),
            (Some(10), Some(10)),
        ] {
            assert!(attached_sheet_record(window, root, &records).is_none());
        }
    }

    // 【補足】WindowServer に同じ PID の行が多数あっても、AX で対応付けられていなければ競合扱いしないことを確認する
    // （Electron 等の描画用サーフェスで誤って入力を拒否しないため）。
    #[test]
    fn compositor_surfaces_do_not_create_keyboard_ambiguity() {
        let rows = [(42, 10), (42, 11), (42, 12), (42, 13), (42, 14), (42, 15)];
        let records = [ax_window(10, Some(false))];

        assert_eq!(
            count_competing_keyboard_destinations(42, 10, rows, &records),
            0
        );
    }

    // 【補足】AX でも対応付けられた別ウィンドウがあれば、競合する入力先として 1 と数えることを確認する。
    #[test]
    fn independently_mapped_sibling_remains_ambiguous() {
        let rows = [(42, 10), (42, 11)];
        let records = [ax_window(10, Some(false)), ax_window(11, Some(false))];

        assert_eq!(
            count_competing_keyboard_destinations(42, 10, rows, &records),
            1
        );
    }

    // 【補足】最小化された別ウィンドウはキー入力先にならないので数えないことを確認する。
    #[test]
    fn minimized_mapped_sibling_is_not_a_keyboard_destination() {
        let rows = [(42, 10), (42, 11)];
        let records = [ax_window(10, Some(false)), ax_window(11, Some(true))];

        assert_eq!(
            count_competing_keyboard_destinations(42, 10, rows, &records),
            0
        );
    }

    // 【補足】AX にない同 PID の行（99）や、AX にあっても別 PID の行（7, 11）は数えないことを確認する。
    #[test]
    fn unmapped_window_server_sibling_is_not_a_keyboard_destination() {
        let rows = [(42, 10), (42, 99), (7, 11)];
        let records = [ax_window(10, Some(false)), ax_window(11, Some(false))];

        assert_eq!(
            count_competing_keyboard_destinations(42, 10, rows, &records),
            0
        );
    }
}
