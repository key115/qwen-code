//! AX action dispatch — the preferred click/interaction path for indexed elements.
//!
//! インデックスで指定した要素のクリックや対話操作では、AX アクションの実行を優先する。

// 【補足】このファイルの役割: macOS のアクセシビリティ API（AX）を使い、座標クリックではなく
// 「要素に対する意味上の操作」（AXPress などのアクション実行、選択・フォーカス・値の設定）を行う。
// エージェントが UI ツリーのインデックスで要素を指定した場合、まずこの経路を使う（座標がずれない・
// 前面に出さなくてよいため）。主な呼び出し元は tools/click.rs（クリック・選択）、
// document_edit.rs（focus_element / is_element_focused）、input/mod.rs が perform_ax_action を再公開。
// 【補足】element_ptr: usize は AXUIElementRef（C ポインタ）を整数として受け渡したもの。
// キャッシュ（ax/cache.rs 等）に保持された要素を指し、呼び出し側が有効性を保証する。

use crate::ax::bindings::*;
use core_foundation::base::{CFEqual, CFRelease, CFRetain, CFTypeRef};

// 【補足】選択可能なコンテナを探して親方向へたどる最大段数。無限ループや深すぎる探索を防ぐ上限。
const MAX_SELECTION_ANCESTORS: usize = 8;

fn is_selectable_container_role(role: &str) -> bool {
    matches!(role, "AXRow" | "AXCell" | "AXListItem" | "AXImage")
}

// 【補足】AXSelected 書き込みの結果を 3 通りに分類する。
// - 属性が未対応 → Ok(None): 呼び出し元はポインター（座標クリック）での代替を試してよい。
// - 成功かつ読み戻しで true → Ok(Some(role)): 選択成功。
// - それ以外（成否不明）→ Err: 二重操作を避けるため代替も行わず、LLM に再観察を促す。
fn selection_write_result(
    role: String,
    status: AXError,
    selected: Option<bool>,
) -> anyhow::Result<Option<String>> {
    if status == kAXErrorAttributeUnsupported {
        return Ok(None);
    }
    if status == kAXErrorSuccess && selected == Some(true) {
        return Ok(Some(role));
    }
    anyhow::bail!(
        "AXSelected write on {role} could not be confirmed (AX error {status}); \
         observe before retrying; no additional selection or pointer action was sent"
    )
}

/// Select the nearest list-like element at or above `element_ptr` and confirm
/// the write through `AXSelected` read-back.
///
/// Finder and other AppKit collection views commonly expose an item's label as
/// an actionable child (`AXTextField`) while the selectable object is its
/// parent `AXRow`. Neither object necessarily advertises `AXPress`, and Finder
/// can return `kAXErrorCannotComplete` for a press on the row. The semantic
/// choice is made before dispatch by setting the row's `AXSelected` attribute.
///
/// Finder icon views expose each selectable file directly as an `AXImage` with
/// an `AXSelected` attribute, so that role is included alongside the standard
/// row-like containers. The fallback remains bounded and requires a successful
/// `AXSelected=true` read-back, so an arbitrary failed image/button press cannot
/// become a claimed success. `Ok(None)` permits a pointer alternative only
/// when no selection write was attempted or the attribute was unsupported.
/// Any uncertain write stops both the ancestor search and the caller's fallback.
///
/// `element_ptr` 自体またはその祖先で最も近いリスト状の要素を
/// 選択し、`AXSelected` を読み直して書き込み結果を確認する。
///
/// Finder などの AppKit コレクションビューは、項目のラベルを操作可能な子（`AXTextField`）として
/// 公開することが多い。実際に選択できるのは親の `AXRow`。どちらも `AXPress` を公開し
/// ていない場合があり、Finder は行を押す操作に `kAXErrorCannotComplete` を返すことも
/// ある。ここでは配送前にその行の `AXSelected` 属性を設定して、意味上の選択を行う。
///
/// Finder のアイコン表示は選択可能なファイルを、`AXSelected` 属性を持つ `AXImage` として
/// 直接公開するので、通常の行に相当するコンテナと併せてこのロールも対象とする。
/// 代替経路には上限があり、`AXSelected=true` の読み戻しに成功した場合だけ選択成功と
/// する。それにより、画像やボタンを押す操作が失敗しても成功と誤認しない。`Ok(None)` が
/// ポインターによる代替操作を許すのは、選択を書き込んでいないか、その属性が未対応の
/// 場合だけ。書き込み成否が不明なら、祖先の探索も呼び出し元の代替経路もそこで止める。
pub fn select_nearest_container(element_ptr: usize) -> anyhow::Result<Option<String>> {
    // 【補足】owns_current は「current を自分で取得した（CFRelease する責任がある）か」。
    // 最初の要素は呼び出し元の所有物なので解放せず、AXParent で得た親は解放する。
    // Core Foundation の参照カウントを手動管理するための旗で、以下の 3 関数で共通のパターン。
    let mut current = element_ptr as AXUIElementRef;
    let mut owns_current = false;

    for _ in 0..MAX_SELECTION_ANCESTORS {
        let role = unsafe { copy_string_attr(current, "AXRole") }.unwrap_or_default();
        if is_selectable_container_role(&role)
            && unsafe { copy_bool_attr(current, "AXSelected") }.is_some()
        {
            let err = unsafe { set_bool_attr_true(current, "AXSelected") };
            let selected = if err == kAXErrorSuccess {
                unsafe { copy_bool_attr(current, "AXSelected") }
            } else {
                None
            };
            if owns_current {
                unsafe { CFRelease(current as CFTypeRef) };
            }
            return selection_write_result(role, err, selected);
        }

        let parent = unsafe { copy_element_attr(current, "AXParent") };
        if owns_current {
            unsafe { CFRelease(current as CFTypeRef) };
        }
        let Some(parent) = parent else {
            return Ok(None);
        };
        current = parent;
        owns_current = true;
    }

    if owns_current {
        unsafe { CFRelease(current as CFTypeRef) };
    }
    Ok(None)
}

/// Read the selection state of the nearest collection-like element without
/// mutating it. This is used to verify a coordinate fallback when AppKit
/// exposes `AXSelected` but refuses to set it directly (notably Finder icon
/// views).
///
/// 最も近いコレクション状の要素の選択状態を、変更せずに読み取る。
/// Finder のアイコン表示など、AppKit が `AXSelected` を公開していても
/// 直接設定できない場合に、座標を使った代替操作の結果を検証するために使う。
pub fn nearest_container_selection_state(element_ptr: usize) -> Option<(String, bool)> {
    let mut current = element_ptr as AXUIElementRef;
    let mut owns_current = false;

    for _ in 0..MAX_SELECTION_ANCESTORS {
        let role = unsafe { copy_string_attr(current, "AXRole") }.unwrap_or_default();
        if is_selectable_container_role(&role) {
            if let Some(selected) = unsafe { copy_bool_attr(current, "AXSelected") } {
                if owns_current {
                    unsafe { CFRelease(current as CFTypeRef) };
                }
                return Some((role, selected));
            }
        }

        let parent = unsafe { copy_element_attr(current, "AXParent") };
        if owns_current {
            unsafe { CFRelease(current as CFTypeRef) };
        }
        let Some(parent) = parent else {
            return None;
        };
        current = parent;
        owns_current = true;
    }

    if owns_current {
        unsafe { CFRelease(current as CFTypeRef) };
    }
    None
}

/// A retained selection context for proving the settled result of a modified
/// pointer click.
///
/// Reading only the target's `AXSelected` bit is insufficient for multi-select:
/// AppKit can expose a transient target transition while it is still resolving
/// the synthetic gesture, and a modifier-less outcome can replace the prior
/// selection with the target. Keep the target and every selected sibling alive
/// across delivery so callers can require both the intended target transition
/// and preservation of the pre-existing selection.
///
/// 修飾キーを併用したポインタークリックの状態が落ち着いたあと、
/// 期待した結果を確認するために保持する選択コンテキスト。
///
/// 複数選択の確認には、対象の `AXSelected` ビットを読むだけでは足りない。
/// AppKit が合成ジェスチャーをまだ処理している間に一時的な選択変化が
/// 観測される場合があり、修飾キーなしとして処理されると、それまでの選択が
/// 対象1件に置き換わる。配送中は対象と選択済みの同階層の要素をすべて保持し、
/// 呼び出し元が対象の状態変化と既存の選択の維持の両方を確認できるようにする。
pub struct SelectionReadback {
    role: String,
    target: AXUIElementRef,
    peer_model_observed: bool,
    previously_selected_peers: Vec<AXUIElementRef>,
}

// 【補足】observe() は (対象が選択されているか, 以前選択されていた兄弟要素が全て選択を維持しているか)
// を返す。peer_model_observed が false（親の子一覧に対象が見つからなかった）なら、
// 兄弟の維持は証明できないので常に false とする。
impl SelectionReadback {
    pub fn role(&self) -> &str {
        &self.role
    }

    pub fn observe(&self) -> Option<(bool, bool)> {
        let target_selected = unsafe { copy_bool_attr(self.target, "AXSelected") }?;
        let peers_preserved = self.peer_model_observed
            && self
                .previously_selected_peers
                .iter()
                .all(|&peer| unsafe { copy_bool_attr(peer, "AXSelected") } == Some(true));
        Some((target_selected, peers_preserved))
    }
}

// 【補足】保持していた対象・兄弟要素の参照を解放する（CFRetain / copy で取得した分）。
impl Drop for SelectionReadback {
    fn drop(&mut self) {
        unsafe {
            CFRelease(self.target as CFTypeRef);
            for peer in self.previously_selected_peers.drain(..) {
                CFRelease(peer as CFTypeRef);
            }
        }
    }
}

/// Capture the nearest selectable container and its currently-selected peers.
/// Returns `None` when the platform does not expose a readable selection model;
/// callers must then leave the action unverifiable instead of inventing proof.
///
/// 最も近い選択可能コンテナと、同階層の現在選択されている要素を記録する。
/// プラットフォームが読み取り可能な選択モデルを公開しない場合は `None` を
/// 返す。そのとき呼び出し元は証拠を仮定せず、操作結果を検証不能とする。
pub fn capture_nearest_container_selection(element_ptr: usize) -> Option<SelectionReadback> {
    let mut current = element_ptr as AXUIElementRef;
    let mut owns_current = false;

    for _ in 0..MAX_SELECTION_ANCESTORS {
        let role = unsafe { copy_string_attr(current, "AXRole") }.unwrap_or_default();
        if is_selectable_container_role(&role)
            && unsafe { copy_bool_attr(current, "AXSelected") }.is_some()
        {
            if !owns_current {
                unsafe { CFRetain(current as CFTypeRef) };
            }
            let target = current;
            let parent = unsafe { copy_element_attr(target, "AXParent") };
            let mut peers = Vec::new();
            let mut peer_model_observed = false;
            if let Some(parent) = parent {
                for child in unsafe { copy_children(parent) } {
                    let is_target =
                        unsafe { CFEqual(child as CFTypeRef, target as CFTypeRef) != 0 };
                    peer_model_observed |= is_target;
                    if !is_target && unsafe { copy_bool_attr(child, "AXSelected") } == Some(true) {
                        peers.push(child);
                    } else {
                        unsafe { CFRelease(child as CFTypeRef) };
                    }
                }
                unsafe { CFRelease(parent as CFTypeRef) };
            }
            return Some(SelectionReadback {
                role,
                target,
                peer_model_observed,
                previously_selected_peers: peers,
            });
        }

        let parent = unsafe { copy_element_attr(current, "AXParent") };
        if owns_current {
            unsafe { CFRelease(current as CFTypeRef) };
        }
        let Some(parent) = parent else {
            return None;
        };
        current = parent;
        owns_current = true;
    }

    if owns_current {
        unsafe { CFRelease(current as CFTypeRef) };
    }
    None
}

// 【補足】AXEnabled が明示的に false のときだけ拒否する（None=報告なし は許可）。
// エラーメッセージは LLM が読むので、前面配送や bring_to_front という次の手を示している。
fn ensure_ax_enabled(enabled: Option<bool>, action: &str) -> anyhow::Result<()> {
    if enabled == Some(false) {
        anyhow::bail!(
            "refusing {action}: the target reports AXEnabled=false. \
             Retry this action with delivery_mode:\"foreground\" or call bring_to_front first"
        );
    }
    Ok(())
}

/// Refuse AX actions that macOS reports as disabled.
///
/// This must be checked immediately before dispatch rather than trusting the
/// cached snapshot value: foreground delivery can make a menu item live after
/// it was resolved, while backgrounding can disable it in the other direction.
///
/// macOS が無効と報告する AX アクションは拒否する。
///
/// キャッシュしたスナップショットの値に頼らず、実行直前に確認する。
/// 対象解決のあとにウィンドウが最前面に来ればメニュー項目が
/// 有効になる場合があり、背面に回れば逆に無効になることもある。
pub fn ensure_ax_action_enabled(element_ptr: usize, action: &str) -> anyhow::Result<()> {
    let enabled = unsafe { copy_bool_attr(element_ptr as AXUIElementRef, "AXEnabled") };
    ensure_ax_enabled(enabled, action)
}

/// Perform an AX action on a cached element.
///
/// キャッシュされた要素に AX アクションを実行する。
pub fn perform_ax_action(element_ptr: usize, action: &str) -> anyhow::Result<()> {
    let ax_action = map_action(action);
    ensure_ax_action_enabled(element_ptr, ax_action)?;
    let err = unsafe { perform_action(element_ptr as AXUIElementRef, ax_action) };

    if err == kAXErrorSuccess {
        Ok(())
    } else {
        anyhow::bail!("AXUIElementPerformAction({action}) failed with error {err}")
    }
}

// 【補足】ツール引数のアクション名（小文字の別名を含む）を AX のアクション名に変換する。
// 未知の名前は AXPress（既定のクリック相当）に倒す。
fn map_action(action: &str) -> &'static str {
    match action.to_lowercase().as_str() {
        "press" | "click" => "AXPress",
        "show_menu" | "right_click" | "rightclick" => "AXShowMenu",
        "pick" => "AXPick",
        "confirm" => "AXConfirm",
        "cancel" => "AXCancel",
        "open" => "AXOpen",
        _ => "AXPress",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】書き込み成否が不明なケース（読み戻し false/取得不可、各種 AX エラー）はすべて Err になり、
    // ポインターでの代替操作に進まないことを確認する（二重選択・誤操作の防止）。
    #[test]
    fn uncertain_selection_write_cannot_reach_a_pointer_alternative() {
        for (status, selected) in [
            (kAXErrorSuccess, Some(false)),
            (kAXErrorSuccess, None),
            (kAXErrorFailure, None),
            (kAXErrorInvalidUIElement, None),
            (-25206, Some(true)),
        ] {
            let mut pointer_sent = false;
            let result = selection_write_result("AXRow".into(), status, selected).map(|role| {
                if role.is_none() {
                    pointer_sent = true;
                }
            });
            assert!(result.is_err(), "status={status}, selected={selected:?}");
            assert!(!pointer_sent);
        }
    }

    // 【補足】確認済み成功（Some(role)）と未対応（None=代替可）が区別されることを確認する。
    #[test]
    fn confirmed_and_unsupported_selection_writes_keep_distinct_outcomes() {
        assert_eq!(
            selection_write_result("AXRow".into(), kAXErrorSuccess, Some(true)).unwrap(),
            Some("AXRow".into())
        );
        assert_eq!(
            selection_write_result("AXRow".into(), kAXErrorAttributeUnsupported, None).unwrap(),
            None,
            "an explicitly unsupported write permits a pointer alternative"
        );
    }

    // 【補足】無効な要素は実行前に拒否され、メッセージに次の手（foreground 配送 / bring_to_front）が含まれること。
    #[test]
    fn disabled_elements_are_refused_before_dispatch() {
        let error = ensure_ax_enabled(Some(false), "AXPick").unwrap_err();
        let message = error.to_string();
        assert!(message.contains("AXEnabled=false"));
        assert!(message.contains("delivery_mode:\"foreground\""));
        assert!(message.contains("bring_to_front"));
    }

    // 【補足】有効、または AXEnabled を報告しない要素は許可されること。
    #[test]
    fn enabled_or_unreported_state_is_allowed() {
        assert!(ensure_ax_enabled(Some(true), "AXPress").is_ok());
        assert!(ensure_ax_enabled(None, "AXPress").is_ok());
    }

    // 【補足】選択の代替経路が対象とするロールが、行・セル・リスト項目・画像に限られることを確認する。
    #[test]
    fn selection_fallback_is_limited_to_collection_item_roles() {
        for role in ["AXRow", "AXCell", "AXListItem", "AXImage"] {
            assert!(is_selectable_container_role(role), "{role}");
        }
        for role in ["AXButton", "AXTextField", "AXWindow", "AXOutline"] {
            assert!(!is_selectable_container_role(role), "{role}");
        }
    }
}

/// Set AXFocused=true on an element (for pre-focusing before key press).
///
/// 要素に AXFocused=true を設定する。キーを押す前に対象要素へフォーカスする際に使う。
pub fn focus_element(element_ptr: usize) -> anyhow::Result<()> {
    let err = unsafe { set_bool_attr_true(element_ptr as AXUIElementRef, "AXFocused") };
    if err == kAXErrorSuccess {
        Ok(())
    } else {
        // Focus errors are often benign (element doesn't support focus).
        // フォーカス非対応の要素もあるため、フォーカス設定のエラーだけでは異常とは限らない。
        tracing::warn!("AXSetAttribute(AXFocused) returned {err}");
        Ok(())
    }
}

/// Report whether `element_ptr` is the application's currently focused element.
///
/// This is a read-only confirmation for the foreground typing rung: an
/// `AXFocused` write can be accepted by the element and then immediately
/// clobbered when AppKit installs the window's remembered first responder, so
/// "the write returned success" is not evidence that focus stuck. Identity is
/// compared with `CFEqual` because the app hands back a fresh `AXUIElementRef`
/// for the same underlying element.
///
/// A `false` return is deliberately conservative: an app whose
/// `AXFocusedUIElement` is unreadable reports not-focused, which at worst costs
/// one extra re-apply.
///
/// `element_ptr` がそのアプリケーションで現在フォーカス中の要素かどうかを返す。
///
/// フォアグラウンドのテキスト入力で使う読み取り専用の確認。要素が `AXFocused` への
/// 書き込みを受理しても、直後に AppKit がウィンドウの記憶していたファーストレスポンダーを
/// 戻すことがある。書き込み成功だけではフォーカスが維持された証拠にならない。アプリは
/// 同一要素でも新しい `AXUIElementRef` を返すので、`CFEqual` で同一性を比較する。
///
/// `false` は保守的な結果。アプリの `AXFocusedUIElement` を読み取れなければ、
/// フォーカスされていないものと報告する。その影響は多くても1回余分に設定を試すだけ。
pub fn is_element_focused(pid: i32, element_ptr: usize) -> bool {
    unsafe {
        let Some(focused) = crate::ax::bindings::focused_element_of_pid(pid) else {
            return false;
        };
        let same = CFEqual(focused as CFTypeRef, element_ptr as CFTypeRef) != 0;
        CFRelease(focused as CFTypeRef);
        same
    }
}

/// Set the AXValue of an element (for dropdowns, text fields, etc.).
///
/// ドロップダウンやテキストフィールドなどの要素に AXValue を設定する。
pub fn set_ax_value(element_ptr: usize, value: &str) -> anyhow::Result<()> {
    let err = unsafe { set_string_attr(element_ptr as AXUIElementRef, "AXValue", value) };
    if err == kAXErrorSuccess {
        Ok(())
    } else {
        anyhow::bail!("AXUIElementSetAttributeValue(AXValue) failed with error {err}")
    }
}
