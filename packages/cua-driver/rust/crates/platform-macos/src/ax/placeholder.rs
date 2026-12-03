use super::bindings::*;
// 【補足】このファイルの役割: 検索フィールドの中にある「ロールを持たない空の装飾要素」を
// 見分ける判定関数を 1 つだけ提供する。呼び出し元は ax/tree.rs のツリー走査で、
// AXRole が読めない要素に出会ったときに、この判定が真ならその要素を黙って読み飛ばす。
// この判定がないと、ロールなし要素を「取得不完全」とみなして、ツリー全体（とトークン）が
// 無効扱いになってしまう。
use core_foundation::{
    array::{CFArray, CFArrayGetCount},
    base::{CFRelease, CFType, CFTypeRef, TCFType},
    string::CFString,
};

// 【補足】属性を 1 つ読み、AX のステータスコードと値（あれば）の両方を返す小さなヘルパー。
// 値は wrap_under_create_rule で CFType に包むので、スコープを抜けると自動解放される。
unsafe fn read(element: AXUIElementRef, name: &str) -> (AXError, Option<CFType>) {
    let name = CFString::new(name);
    let mut value: CFTypeRef = std::ptr::null();
    let status = AXUIElementCopyAttributeValue(element, name.as_concrete_TypeRef(), &mut value);
    let value = (!value.is_null()).then(|| CFType::wrap_under_create_rule(value));
    (status, value)
}

// AppKit's Help search can retain an empty, roleless decoration. It is already
// omitted from the rendered tree; do not let it invalidate every real token.
// Any missing proof leaves the ordinary incomplete-capture path in control.
// AppKit のヘルプ検索は、ロールのない空の装飾要素を保持する場合がある。
// 表示ツリーではもともと省く要素なので、それが原因で実際のトークンをすべて無効に
// しない。必要な条件を確認できなければ、従来どおり取得不完全として扱う。
pub(super) unsafe fn is_empty_search_field_leaf(element: AXUIElementRef) -> bool {
    // 【補足】以下はすべて満たした場合だけ true を返す（1 つでも外れたら false）:
    // 1. AXRole が「値なし」 2. 親が検索フィールド（AXTextField + AXSearchField）
    // 3. サイズが 0x0 4. 子要素が 0 個 5. タイトルや値などの文字情報がない
    // 6. アクションがない 7. 値・フォーカスを変更できず、フォーカスもされていない
    // 条件を厳しくしているのは、本物の操作対象を誤って読み飛ばさないため。
    let (status, role) = read(element, "AXRole");
    if status != kAXErrorNoValue || role.is_some() {
        return false;
    }
    let Some(parent) = copy_element_attr(element, "AXParent") else {
        return false;
    };
    let search_parent = copy_string_attr(parent, "AXRole").as_deref() == Some("AXTextField")
        && copy_string_attr(parent, "AXSubrole").as_deref() == Some("AXSearchField");
    CFRelease(parent as CFTypeRef);
    if !search_parent {
        return false;
    }

    let (status, size) = read(element, "AXSize");
    let Some(size) = size else { return false };
    if status != kAXErrorSuccess
        || size.type_of() != AXValueGetTypeID()
        || AXValueGetType(size.as_CFTypeRef() as AXValueRef) != kAXValueCGSizeType
    {
        return false;
    }
    let mut dimensions = [f64::NAN; 2];
    if !AXValueGetValue(
        size.as_CFTypeRef() as AXValueRef,
        kAXValueCGSizeType,
        dimensions.as_mut_ptr().cast(),
    ) || dimensions != [0.0, 0.0]
    {
        return false;
    }

    let (status, children) = read(element, "AXChildren");
    let Some(children) = children else {
        return false;
    };
    if status != kAXErrorSuccess
        || children.type_of() != CFArray::<CFType>::type_id()
        || CFArrayGetCount(children.as_CFTypeRef() as _) != 0
    {
        return false;
    }
    for name in [
        "AXTitle",
        "AXDescription",
        "AXValue",
        "AXPlaceholderValue",
        "AXHelp",
    ] {
        let (status, value) = read(element, name);
        if !matches!(status, kAXErrorNoValue | kAXErrorAttributeUnsupported) || value.is_some() {
            return false;
        }
    }
    let actions = copy_action_names_with_status(element);
    if !actions.complete || !actions.actions.is_empty() {
        return false;
    }
    for name in ["AXValue", "AXFocused"] {
        let settable = is_attribute_settable_with_status(element, name);
        if !settable.complete || settable.value != Some(false) {
            return false;
        }
    }
    let focused = copy_bool_attr_with_status(element, "AXFocused");
    focused.complete && focused.value == Some(false)
}
