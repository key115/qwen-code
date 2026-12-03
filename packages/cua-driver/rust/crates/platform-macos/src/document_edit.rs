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

// 【補足】このファイルの役割: AX（アクセシビリティ API）でテキスト欄の値を書き換えたあと、
// TextEdit などの文書ベースアプリが「変更あり」と認識して保存してくれるよう後処理をする。
// 主な呼び出し元は tools/set_value.rs（値の全置換、caret_to_end=true）と
// tools/type_text.rs（AX 経由の挿入、caret_to_end=false）。結果の DocumentEdited は
// ツール結果の文面（note）と構造化フィールド（structured）としてエージェント（LLM）に返される。
// これが無いと「画面上は書き換わったのに保存すると元に戻る」という静かなデータ消失が起きる。
// 【補足】Rust の `//!` はモジュール（このファイル）自体のドキュメント、`///` は直後の項目の
// ドキュメントで、Java の Javadoc に相当する。

use std::time::Duration;

use crate::ax::bindings::{
    copy_element_attr, copy_string_attr, AXUIElementRef, AXUIElementSetAttributeValue,
};

/// What the document's edited mark showed after an AX text write.
///
/// AX 経由でテキストを書き込んだ後に確認した、文書の編集状態。
///
/// 【補足】Rust の enum は Java の enum に近いが、ここでは単なる 3 状態の値。
/// `Copy` を derive しているので、値渡しでも所有権の移動を気にせず使える。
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
    ///
    /// 【補足】戻り値は先頭に空白を含む英文で、呼び出し側がツール結果の本文末尾に連結する前提。
    /// NotMarked のときは「キー入力で打ち直す」など LLM が次に取るべき行動を具体的に示している。
    /// 文字列はプログラムの値（LLM が読む）なので翻訳しない。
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
    ///
    /// 【補足】`Option<bool>` は Java の `Boolean`（null 可）に相当する 3 値表現。
    /// None=文書ではない、Some(true)=編集済みにできた、Some(false)=できなかった。
    pub fn structured(self) -> Option<bool> {
        match self {
            DocumentEdited::NotADocument => None,
            DocumentEdited::NotMarked => Some(false),
            DocumentEdited::Marked => Some(true),
        }
    }
}

use crate::ax::bindings::AXValueCreate;
// 【補足】AXValueCreate に渡す型コード。4 は macOS の kAXValueCFRangeType（CFRange 型）。
const AX_VALUE_CF_RANGE: i32 = 4;

// 【補足】macOS の CFRange 構造体（位置と長さ）と同じメモリ配置にするための定義。
// `#[repr(C)]` で C と同じフィールド配置を保証し、ポインタとして AXValueCreate に渡せるようにする。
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
///
/// 【補足】`unsafe fn` は「呼び出し側が安全条件（ここでは要素が有効なこと）を保証する」という
/// Rust の約束。copy_element_attr で取得した window は Core Foundation の参照カウント付き
/// オブジェクトなので、使い終わったら CFRelease で手動解放する（Java の GC と異なる点）。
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
///
/// 【補足】処理の流れ:
/// 1. 文書ウィンドウでなければ NotADocument を返して終了（保存の概念がない）。
/// 2. アプリのキーウィンドウが要素のウィンドウと一致すれば、そのまま
///    send_net_zero_edit（スペース→バックスペース）を送る。これが最も一般的な経路。
/// 3. 一致しない（他の文書ウィンドウがキー）場合は、AppleScript 相当の問い合わせ
///    （apple_events::document_modified）で文書の変更フラグを確認し、
///    すでに変更済みなら何もしない／読めなければ諦める。
/// 4. 未変更なら skylight::activate_without_raise で一時的にこのウィンドウをキーにして
///    編集を送り、元のキーウィンドウに戻してから、再度変更フラグで結果を確かめる。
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
    // 【補足】元のキーウィンドウを覚えておき、編集後に戻す（利用者の作業状態を乱さないため）。
    // 120ms の待機はウィンドウのキー状態切り替えがアプリ側に反映されるまでの猶予。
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
///
/// 【補足】手順:
/// 1. 必要ならキャレットを末尾へ移し、要素に AX フォーカスを当てて実際にフォーカスされたか確認する。
/// 2. 現在の値と選択範囲を読む。選択が長さ 0（キャレットのみ）でなければ中止
///    （選択中にスペースを打つと選択テキストが消えてしまうため）。
/// 3. 「キャレット位置にスペースが入った文字列」を期待値として作り、space キーを送って一致を待つ。
/// 4. delete（バックスペース）を送り、元の値に戻ったことを確認できれば Marked。
/// 位置は UTF-16 単位で数える（macOS の NSString / AX の範囲が UTF-16 単位のため。
/// Rust の String は UTF-8 なので encode_utf16 で変換している）。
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

// 【補足】要素の AXValue が expected になるまで最大 150ms、5ms 間隔でポーリングする。
// キーイベントは非同期にアプリへ届くため、送信直後に値を読んでも反映前のことがある。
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
///
/// 【補足】AXSelectedTextRange に (末尾位置, 長さ0) の CFRange を書き込んでキャレットを移す。
/// 失敗しても戻り値は捨てる（後続の send_net_zero_edit が選択範囲を読み直して検証するため）。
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

// 【補足】単体テスト。macOS の AX を使わずに検証できる部分（各状態の説明文と構造化値の対応）だけを確認する。
// NotADocument では何も言わない、NotMarked では警告を出す、という LLM への伝え方の契約を固定している。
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
