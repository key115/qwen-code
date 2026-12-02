// Portions adapted from trycua/cua 0.35.4, Copyright (c) 2025 Cua AI. MIT license.
//! Keep a document's edited state in step with accessibility text writes.
//!
//! An `AXValue` write, or an `AXSelectedText` insert, changes an `NSTextView`'s
//! text without going through its edit model: no undo entry is registered and
//! the `NSDocument` is not marked edited. TextEdit then never autosaves the
//! change, and closing or saving keeps the old content on disk (Bench v2
//! DS-07). Key events do go through the edit model.
//!
//! After an AX write that changed the text of a document window (one with an
//! `AXDocument` URL), this sends one net-zero edit as key events (a space and
//! a backspace), which registers the change with the document without
//! changing its content, and checks that the text did not move. There is no
//! accessibility readback of the edited state: `AXEdited` on the close button
//! stays false for autosave-in-place documents even after a typed edit (VM
//! check, TextEdit, 11 Oct 2026); TextEdit's autosave writing the new text is
//! the evidence.
//!
//! アクセシビリティ経由でテキストを書いた変更を、文書の編集状態にも反映させる。
//!
//! `AXValue` の書き込みや `AXSelectedText` による挿入は、`NSTextView` のテキストを
//! 書き換えても編集モデルを経由しない。取り消し履歴に登録されず、`NSDocument` も編集済みに
//! ならない。そのため TextEdit は変更を自動保存せず、閉じたり保存したりしてもディスク上の
//! 内容は以前のままだった（Bench v2 DS-07）。キーイベントは通常の編集モデルを通る。
//!
//! `AXDocument` の URL を持つ文書ウィンドウに AX 経由で書き込み、テキストが変化した場合
//! は、スペースを1つ入力してすぐにバックスペースで消す。この差し引きゼロのキー編集で、
//! 内容を変えずに文書側へ編集を登録し、テキストが変わっていないことも確認する。
//! アクセシビリティ経由では編集状態を読み戻せない。2026年10月11日の TextEdit の
//! 仮想マシン検証では、自動保存される文書の閉じるボタンの `AXEdited` は、実際にキー入力して
//! も false のままだった。TextEdit の自動保存で新しいテキストが書き出されたことが根拠となる。

use std::time::Duration;

use crate::ax::bindings::{
    copy_element_attr, copy_string_attr, AXUIElementRef, AXUIElementSetAttributeValue,
};

/// What the document's edited mark showed after an AX text write.
///
/// AX 経由でテキストを書き込んだ後に確認した、文書の編集状態。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentEdited {
    /// The element is not in a document window, so there is nothing to save.
    ///
    /// 要素は文書ウィンドウ内にないので、保存対象はない。
    NotADocument,
    /// The driver sent a net-zero key edit and the text did not move.
    ///
    /// 内容が差し引きゼロになるキー編集を送り、テキストが変わらなかった。
    Marked,
    /// The key edit could not be sent to this window, or the text moved. A
    /// save may keep the old content.
    ///
    /// このウィンドウにキー編集を送れなかったか、テキストが
    /// 変化した。保存しても以前の内容が残る可能性がある。
    NotMarked,
}

impl DocumentEdited {
    /// A sentence for the tool result, or nothing when there is nothing to say.
    ///
    /// ツールの結果に載せる説明文。伝えるべきことがなければ何も返さない。
    pub fn note(self) -> &'static str {
        match self {
            DocumentEdited::NotADocument => "",
            DocumentEdited::Marked => {
                " A net-zero key edit (space, backspace) was sent so the document registers the \
                 change and saves it; an accessibility write alone does not."
            }
            DocumentEdited::NotMarked => {
                " Warning: the document is not marked edited, so saving or closing it may keep \
                 the old content. Type the text with key events instead (click the field, then \
                 type_text), or edit it in the foreground."
            }
        }
    }

    /// The structured value, `None` when the element is not in a document.
    ///
    /// 構造化した値。要素が文書の中になければ `None`。
    pub fn structured(self) -> Option<bool> {
        match self {
            DocumentEdited::NotADocument => None,
            DocumentEdited::NotMarked => Some(false),
            DocumentEdited::Marked => Some(true),
        }
    }
}

use crate::ax::bindings::AXValueCreate;
const AX_VALUE_CF_RANGE: i32 = 4;

#[repr(C)]
struct CfRange {
    location: isize,
    length: isize,
}

/// Whether `element` sits in a document window (its window has an
/// `AXDocument` URL).
///
/// # Safety
/// `element` must be a live `AXUIElementRef`.
///
/// `element` の所属ウィンドウが `AXDocument` の URL を持つ文書ウィンドウかどうか。
///
/// `element` は現在も有効な `AXUIElementRef` でなければならない。
unsafe fn in_document_window(element: AXUIElementRef) -> bool {
    let Some(window) = copy_element_attr(element, "AXWindow") else {
        return false;
    };
    let document = copy_string_attr(window, "AXDocument");
    core_foundation::base::CFRelease(window as _);
    document.is_some_and(|url| !url.is_empty())
}

/// Whether the app's key window (its `AXFocusedWindow`) is the element's
/// window, so pid-routed key events reach this text and not another window.
///
/// # Safety
/// `element` must be a live `AXUIElementRef`.
///
/// アプリでキー入力を受け取るウィンドウ（`AXFocusedWindow`）が
/// 要素のウィンドウと同一かどうか。これで PID 宛てのキーイベントが
/// 別のウィンドウでなく、このテキストに届くことを確認する。
///
/// `element` は現在も有効な `AXUIElementRef` でなければならない。
unsafe fn keys_reach_element_window(pid: i32, element: AXUIElementRef) -> bool {
    let Some(window) = copy_element_attr(element, "AXWindow") else {
        return false;
    };
    let own = crate::ax::bindings::ax_get_window_id(window);
    core_foundation::base::CFRelease(window as _);
    own.is_some() && crate::ax::bindings::focused_window_id_of_pid(pid) == own
}

/// After an AX text write on `element` (in `pid`) that changed its value, make
/// sure its document is marked edited. See the module docs.
///
/// # Safety
/// `element` must be a live `AXUIElementRef` for the duration of the call.
/// `caret_to_end` puts the caret at the end first (after replacing the whole
/// value); otherwise the edit happens at the caret, which an insert leaves
/// collapsed just after the inserted text.
///
/// `pid` 内の `element` に AX 経由で書き込み、値が変わった場合に、
/// 文書も編集済みとして扱われるようにする。詳細はモジュールの説明を参照。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` でなければならない。全体の値を
/// 置き換えたあと、`caret_to_end` が有効なら最初にキャレットを末尾へ移す。そうでなければ
/// 現在のキャレット位置で編集する。挿入直後は選択範囲が挿入内容の直後の1点に縮んでいる。
pub unsafe fn ensure_marked_after_ax_write(
    pid: i32,
    element: AXUIElementRef,
    caret_to_end: bool,
) -> DocumentEdited {
    if !in_document_window(element) {
        return DocumentEdited::NotADocument;
    }
    if keys_reach_element_window(pid, element) {
        return send_net_zero_edit(pid, element, caret_to_end);
    }
    // With several windows open, the app's key window is another document,
    // and pid-routed keys go there. Make this window key inside the app
    // through its focus record (no activation, no raise; the user's window
    // keeps key status), send the net-zero edit, and hand key back. The
    // app's AXFocusedWindow does not follow a focus record, so the proof is
    // the document's own modified flag, read through the app's scripting
    // interface (only when Automation is already allowed).
    // 複数のウィンドウが開いていると、別の文書がアプリのキーウィンドウになり、PID 宛てのキーが
    // そちらに届くことがある。フォーカス記録を使ってアプリ内でこのウィンドウをキーウィンドウにし、
    // 内容が差し引きゼロになる編集を送り、元のウィンドウに戻す。アプリをアクティブ化した
    // り前面に出したりせず、利用者のウィンドウはキー状態を保つ。アプリの AXFocusedWindow は
    // この記録に追随しないため、オートメーションがすでに許可されている場合に限り、
    // アプリのスクリプトインターフェースで文書自身の変更フラグを読み、結果を確かめる。
    let Some(own) = element_window_id(element) else {
        return DocumentEdited::NotMarked;
    };
    let Some(path) = document_path(element) else {
        return DocumentEdited::NotMarked;
    };
    let Some(bundle_id) = crate::apps::bundle_id_for_pid(pid) else {
        return DocumentEdited::NotMarked;
    };
    // A document that already has unsaved changes autosaves its whole text,
    // the accessibility write included; no keys are needed.
    // 文書に未保存の変更がすでにあれば、アクセシビリティで
    // 書き込んだ部分を含む全文が自動保存される。キーを送る必要はない。
    match crate::apple_events::document_modified(&bundle_id, &path) {
        Some(true) => return DocumentEdited::Marked,
        // Without the readback the edit cannot be proven; send nothing.
        // 結果を読み戻せなければ編集を確認できないので、キーを送らない。
        None => return DocumentEdited::NotMarked,
        Some(false) => {}
    }
    let previous = crate::ax::bindings::focused_window_id_of_pid(pid);
    if !crate::input::skylight::activate_without_raise(pid, own) {
        return DocumentEdited::NotMarked;
    }
    std::thread::sleep(Duration::from_millis(120));
    let sent = send_net_zero_edit(pid, element, caret_to_end);
    if let Some(previous) = previous {
        crate::input::skylight::activate_without_raise(pid, previous);
    }
    if sent == DocumentEdited::Marked
        && crate::apple_events::document_modified(&bundle_id, &path) == Some(true)
    {
        DocumentEdited::Marked
    } else {
        DocumentEdited::NotMarked
    }
}

/// The file behind the element's document window.
///
/// # Safety
/// `element` must be a live `AXUIElementRef`.
///
/// 要素の文書ウィンドウが開いているファイル。
///
/// `element` は現在も有効な `AXUIElementRef` でなければならない。
unsafe fn document_path(element: AXUIElementRef) -> Option<std::path::PathBuf> {
    let window = copy_element_attr(element, "AXWindow")?;
    let url = copy_string_attr(window, "AXDocument");
    core_foundation::base::CFRelease(window as _);
    crate::apple_events::file_url_to_path(&url?)
}

/// Type a space and a backspace into `element` and check the text did not
/// move.
///
/// `element` にスペースとバックスペースを順に
/// 入力し、テキストが変わっていないことを確認する。
unsafe fn send_net_zero_edit(
    pid: i32,
    element: AXUIElementRef,
    caret_to_end: bool,
) -> DocumentEdited {
    if caret_to_end {
        caret_to_end_of(element);
    }
    if crate::input::ax_actions::focus_element(element as usize).is_err()
        || !crate::input::ax_actions::is_element_focused(pid, element as usize)
    {
        return DocumentEdited::NotMarked;
    }
    let Some(before) = copy_string_attr(element, "AXValue") else {
        return DocumentEdited::NotMarked;
    };
    let Some((location, 0)) = crate::tools::select_text::read_range(element) else {
        return DocumentEdited::NotMarked;
    };
    let mut units = before.encode_utf16().collect::<Vec<_>>();
    if location > units.len() {
        return DocumentEdited::NotMarked;
    }
    units.insert(location, u16::from(b' '));
    let Ok(inserted) = String::from_utf16(&units) else {
        return DocumentEdited::NotMarked;
    };
    if crate::input::keyboard::press_key(pid, "space", &[]).is_err()
        || !await_value(element, &inserted)
    {
        return DocumentEdited::NotMarked;
    }
    if crate::input::keyboard::press_key(pid, "delete", &[]).is_ok()
        && await_value(element, &before)
    {
        DocumentEdited::Marked
    } else {
        DocumentEdited::NotMarked
    }
}

unsafe fn await_value(element: AXUIElementRef, expected: &str) -> bool {
    let deadline = std::time::Instant::now() + Duration::from_millis(150);
    loop {
        if copy_string_attr(element, "AXValue").as_deref() == Some(expected) {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// The CGWindowID of the window `element` sits in.
///
/// # Safety
/// `element` must be a live `AXUIElementRef`.
///
/// `element` が属するウィンドウの CGWindowID。
///
/// `element` は現在も有効な `AXUIElementRef` でなければならない。
unsafe fn element_window_id(element: AXUIElementRef) -> Option<u32> {
    let window = copy_element_attr(element, "AXWindow")?;
    let id = crate::ax::bindings::ax_get_window_id(window);
    core_foundation::base::CFRelease(window as _);
    id
}

/// Collapse the selection to the end of the text.
///
/// # Safety
/// `element` must be a live `AXUIElementRef`.
///
/// 選択範囲をテキスト末尾の1点に縮める。
///
/// `element` は現在も有効な `AXUIElementRef` でなければならない。
unsafe fn caret_to_end_of(element: AXUIElementRef) {
    let len = copy_string_attr(element, "AXValue")
        .map(|v| v.encode_utf16().count())
        .unwrap_or(0);
    let range = CfRange {
        location: len as isize,
        length: 0,
    };
    let value = AXValueCreate(AX_VALUE_CF_RANGE, &range as *const CfRange as *const _);
    if !value.is_null() {
        use core_foundation::{base::TCFType, string::CFString};
        let attr = CFString::new("AXSelectedTextRange");
        let _ = AXUIElementSetAttributeValue(element, attr.as_concrete_TypeRef(), value as _);
        core_foundation::base::CFRelease(value as _);
    }
}

#[cfg(test)]
mod tests {
    use super::DocumentEdited;

    #[test]
    fn only_a_document_left_unedited_gets_a_warning() {
        assert_eq!(DocumentEdited::NotADocument.note(), "");
        assert!(DocumentEdited::Marked.note().contains("net-zero key edit"));
        assert!(DocumentEdited::NotMarked
            .note()
            .contains("may keep the old content"));
        assert_eq!(DocumentEdited::NotADocument.structured(), None);
        assert_eq!(DocumentEdited::Marked.structured(), Some(true));
        assert_eq!(DocumentEdited::NotMarked.structured(), Some(false));
    }
}
