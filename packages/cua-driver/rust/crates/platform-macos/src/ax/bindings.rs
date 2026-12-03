//! Raw FFI bindings to the macOS Accessibility API (AXUIElement).
//!
//! We call the C-level AX API directly rather than using a crate wrapper,
//! because most available crates are incomplete or unmaintained.
//!
//! macOS のアクセシビリティ API（AXUIElement）を直接呼び出す FFI バインディング。
//!
//! 利用できるラッパークレートの多くは未実装の部分があるか保守が
//! 止まっているため、C レベルの AX API を直接呼び出す。

#![allow(
    non_upper_case_globals,
    non_camel_case_types,
    non_snake_case,
    dead_code
)]

// 【補足】このファイルの役割: macOS の AX（アクセシビリティ）C API を Rust から呼ぶための FFI 宣言と、
// それを安全寄りに包んだ読み取り・書き込みヘルパーを集めた土台モジュール。ax 配下のほぼ全ファイル
// （tree.rs、exact_target.rs、dialogs.rs、menu.rs など）と tools/ 配下の各ツールがここを使う。
// 読むときの前提知識:
// - FFI（Foreign Function Interface）: `extern "C"` ブロックで C 関数を宣言して直接呼ぶ（Java の JNI に近い）。
//   C 側の安全性はコンパイラが保証できないので、呼ぶ関数は `unsafe fn` になっている。
// - CF（Core Foundation）オブジェクトは参照カウント管理。名前に Copy / Create を含む API で得た値は
//   呼び出し側が所有し、使い終わったら CFRelease が必要（Create Rule）。Get 系は借用（Get Rule）。
// - `*_with_status` 版は値に加えて complete フラグを返す。complete=false は「一時的な失敗で
//   結果が信用できない」ことを表し、tree.rs はツリー取得全体を「不完全」として扱う。
//   値が無いのが正常な状態（属性未対応など）とは区別している。

use core_foundation::{
    array::CFArrayRef,
    base::{CFRelease, CFRetain, CFTypeID, CFTypeRef},
    data::{CFData, CFDataRef},
    string::CFStringRef,
};
use std::os::raw::{c_int, c_void};
use std::time::{Duration, Instant};

// ── AXUIElement opaque type ──────────────────────────────────────────────────
// AXUIElement の不透明型。

// 【補足】C の不透明型（中身を見せない構造体）を Rust で表す定型パターン。実体は扱わず、
// ポインタ AXUIElementRef としてだけ使う。`#[repr(C)]` は C と同じメモリ配置にする指定。
#[repr(C)]
pub struct __AXUIElement(c_void);
pub type AXUIElementRef = *mut __AXUIElement;

// ── AXError ──────────────────────────────────────────────────────────────────
// AXError（AX API の戻り値のエラーコード）。0 が成功、負の値が各種エラー。

pub type AXError = c_int;
pub const kAXErrorSuccess: AXError = 0;
pub const kAXErrorFailure: AXError = -25200;
pub const kAXErrorInvalidUIElement: AXError = -25202;
pub const kAXErrorAttributeUnsupported: AXError = -25205;
pub const kAXErrorNoValue: AXError = -25212;
pub const kAXErrorAPIDisabled: AXError = -25211;

// ── AXValue opaque type ──────────────────────────────────────────────────────
// AXValue の不透明型。

#[repr(C)]
pub struct __AXValue(c_void);
pub type AXValueRef = *mut __AXValue;

pub type AXValueType = c_int;
pub const kAXValueCGPointType: AXValueType = 1;
pub const kAXValueCGSizeType: AXValueType = 2;
pub const kAXValueCGRectType: AXValueType = 3;
pub const kAXValueCFRangeType: AXValueType = 4;
pub const kAXValueIllegalType: AXValueType = 1_000;

// ── Link to AXUIElement functions ────────────────────────────────────────────
// AXUIElement 関数へのリンク。
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    pub fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
    pub fn AXUIElementCreateSystemWide() -> AXUIElementRef;
    pub fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> AXError;
    pub fn AXUIElementCopyAttributeNames(
        element: AXUIElementRef,
        names: *mut CFArrayRef,
    ) -> AXError;
    pub fn AXUIElementCopyActionNames(element: AXUIElementRef, names: *mut CFArrayRef) -> AXError;
    pub fn AXUIElementCopyElementAtPosition(
        application: AXUIElementRef,
        x: f32,
        y: f32,
        element: *mut AXUIElementRef,
    ) -> AXError;
    pub fn AXUIElementPerformAction(element: AXUIElementRef, action: CFStringRef) -> AXError;
    pub fn AXUIElementSetAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: CFTypeRef,
    ) -> AXError;
    pub fn AXUIElementIsAttributeSettable(
        element: AXUIElementRef,
        attribute: CFStringRef,
        settable: *mut u8,
    ) -> AXError;
    pub fn AXUIElementSetMessagingTimeout(
        element: AXUIElementRef,
        timeout_in_seconds: f32,
    ) -> AXError;
    pub fn AXUIElementGetTypeID() -> CFTypeID;
    pub fn AXUIElementGetPid(element: AXUIElementRef, pid: *mut i32) -> AXError;
    pub fn AXIsProcessTrusted() -> bool;
    /// `AXIsProcessTrustedWithOptions(options)` — when called with
    /// `{kAXTrustedCheckOptionPrompt: true}` raises the system Accessibility
    /// prompt if the process isn't already trusted.  Returns the post-prompt
    /// trust state (may still be false if the user dismissed the prompt).
    ///
    /// `AXIsProcessTrustedWithOptions(options)` に `{kAXTrustedCheckOptionPrompt: true}` を
    /// 渡すと、プロセスがまだ信頼されていない場合にシステムの
    /// アクセシビリティ許可ダイアログを表示する。戻り値は表示後の許可状態。
    /// 利用者がダイアログを閉じただけなら false のままの場合がある。
    pub fn AXIsProcessTrustedWithOptions(
        options: core_foundation::dictionary::CFDictionaryRef,
    ) -> bool;

    /// Private SPI: maps an AX window element to its CGWindowID.
    /// Stable since macOS 10.9; used by yabai, Hammerspoon, Accessibility Inspector.
    ///
    /// AX ウィンドウ要素を CGWindowID に対応付ける非公開 SPI。macOS 10.9 以降で
    /// 安定しており、yabai、Hammerspoon、Accessibility Inspector でも使われている。
    pub fn _AXUIElementGetWindow(element: AXUIElementRef, window_id: *mut u32) -> AXError;
}

/// Hit-test one process's accessibility tree at a screen point. The returned
/// element is retained and must be released by the caller.
///
/// # Safety
///
/// The caller must release any returned element exactly once with `CFRelease`.
///
/// 指定プロセスのアクセシビリティツリー内で、画面上の点に
/// ある要素を探す。保持した要素を返すので、呼び出し元が解放する。
///
/// 返された各要素は、呼び出し元が `CFRelease` で必ず1回だけ解放する。
pub unsafe fn element_at_screen_position(pid: i32, x: f64, y: f64) -> Option<AXUIElementRef> {
    let application = AXUIElementCreateApplication(pid);
    if application.is_null() {
        return None;
    }
    let mut element = std::ptr::null_mut();
    let error = AXUIElementCopyElementAtPosition(application, x as f32, y as f32, &mut element);
    CFRelease(application as CFTypeRef);
    (error == kAXErrorSuccess && !element.is_null()).then_some(element)
}

// ── AXValue functions ────────────────────────────────────────────────────────
// AXValue を扱う関数。
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    pub fn AXValueCreate(the_type: AXValueType, value_ptr: *const c_void) -> AXValueRef;
    pub fn AXValueGetTypeID() -> CFTypeID;
    pub fn AXValueGetType(value: AXValueRef) -> AXValueType;
    pub fn AXValueGetValue(
        value: AXValueRef,
        the_type: AXValueType,
        value_ptr: *mut c_void,
    ) -> bool;
}

// 【補足】AXValue から座標・サイズを取り出すときの受け皿。C の CGPoint / CGSize と同じ配置にする。
#[repr(C)]
struct CGPointValue {
    x: f64,
    y: f64,
}

#[repr(C)]
struct CGSizeValue {
    width: f64,
    height: f64,
}

// ── Helper functions ──────────────────────────────────────────────────────────
// 補助関数。AX 属性の読み書きを行うヘルパーをまとめる。

use core_foundation::{array::CFArray, base::TCFType, string::CFString as CFStr};

// 【補足】属性読み取りの結果。T はジェネリクス（Java の型パラメータと同じ考え方）。
// value: 読めた値（無ければ None）、complete: 読み取りが信用できるか（false なら一時的な失敗）。
#[derive(Debug)]
pub struct CopiedAXAttribute<T> {
    pub value: Option<T>,
    pub complete: bool,
}

// Bounded, thread-local trace of why the current AX capture was judged
// incomplete. `walk_tree_bounded` clears it before every walk and drains it
// afterwards so a forced-full observation revision can explain itself instead
// of reporting an opaque `capture_incomplete`.
// 現在の AX キャプチャが不完全と判断された理由を記録する、長さに上限の
// あるスレッドローカルトレース。`walk_tree_bounded` が走査の前に消去し、
// 走査後に内容を取り出す。これにより、完全観測を強制したリビジョンの
// 応答に、`capture_incomplete` だけでなく具体的な理由を載せられる。
thread_local! {
    static INCOMPLETE_NOTES: std::cell::RefCell<Vec<String>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

// 【補足】thread_local! はスレッドごとに別々の値を持つ変数（Java の ThreadLocal に相当）。
// RefCell は実行時に借用チェックを行う可変コンテナで、static でも中身を書き換えられる。
// 理由の記録は最大 12 件で打ち切り、巨大なツリーでメモリや応答サイズが膨らまないようにする。
const MAX_INCOMPLETE_NOTES: usize = 12;

pub(crate) fn reset_incomplete_notes() {
    INCOMPLETE_NOTES.with(|notes| notes.borrow_mut().clear());
}

pub(crate) fn take_incomplete_notes() -> Vec<String> {
    INCOMPLETE_NOTES.with(|notes| std::mem::take(&mut *notes.borrow_mut()))
}

pub(crate) fn note_incomplete(context: &str, detail: &str) {
    INCOMPLETE_NOTES.with(|notes| {
        let mut notes = notes.borrow_mut();
        if notes.len() < MAX_INCOMPLETE_NOTES {
            notes.push(format!("{context}: {detail}"));
        }
    });
}

fn missing_attribute_is_complete(error: AXError) -> bool {
    // kAXErrorFailure is a stable app-side refusal, observed live on
    // TextEdit's AXDescription and SwiftUI's AXSlider value writes — the
    // element consistently answers "no", so it carries no evidence of a
    // mid-capture mutation. Transient busy signals (kAXErrorCannotComplete)
    // still mark the capture incomplete.
    // kAXErrorFailure は、アプリが一貫して要求を拒否している状態。
    // TextEdit の AXDescription や SwiftUI の AXSlider への書き込みで確認されており、
    // キャプチャ途中で状態が変化したことを示すものではない。一時的にビジーであることを
    // 示す kAXErrorCannotComplete の場合は、従来どおり取得不完全とする。
    matches!(
        error,
        kAXErrorNoValue | kAXErrorAttributeUnsupported | kAXErrorFailure
    )
}

/// Classify a failed attribute read, recording every transient verdict.
///
/// 属性の読み取り失敗を分類し、一時的な失敗という判定をすべて記録する。
fn attribute_error_is_complete(attr_name: &str, error: AXError) -> bool {
    if missing_attribute_is_complete(error) {
        return true;
    }
    note_incomplete(attr_name, &format!("ax_error {error}"));
    false
}

/// Record a success-but-null read, which is treated as transient.
///
/// 成功しても戻り値が null だった読み取りを記録する。一時的な失敗として扱う。
fn null_value_incomplete(attr_name: &str) -> bool {
    note_incomplete(attr_name, "null value");
    false
}

/// Whether an AX attribute is currently writable on this element.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// この要素の AX 属性に現在書き込めるかどうか。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn is_attribute_settable(element: AXUIElementRef, attr_name: &str) -> bool {
    is_attribute_settable_with_status(element, attr_name)
        .value
        .unwrap_or(false)
}

// 【補足】AXUIElementIsAttributeSettable の結果を CopiedAXAttribute で返す版。
// 失敗時も value は Some(false)（書き込めないとみなす）で、complete で一時的な失敗かを区別する。
pub unsafe fn is_attribute_settable_with_status(
    element: AXUIElementRef,
    attr_name: &str,
) -> CopiedAXAttribute<bool> {
    let attr = CFStr::new(attr_name);
    let mut settable = 0_u8;
    let error = AXUIElementIsAttributeSettable(element, attr.as_concrete_TypeRef(), &mut settable);
    if error == kAXErrorSuccess {
        return CopiedAXAttribute {
            value: Some(settable != 0),
            complete: true,
        };
    }
    CopiedAXAttribute {
        value: Some(false),
        complete: attribute_error_is_complete(attr_name, error),
    }
}

/// Copy a string attribute from an AX element. Returns `None` on any error.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// AX 要素の文字列属性をコピーする。エラー時は `None` を返す。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn copy_string_attr(element: AXUIElementRef, attr_name: &str) -> Option<String> {
    copy_string_attr_with_status(element, attr_name).value
}

// 【補足】文字列属性の読み取り手順（他の *_with_status 系も同じ形）:
// 1. AXUIElementCopyAttributeValue で値を取得。エラーなら attribute_error_is_complete で complete を判定
// 2. 成功なのに null → 一時的な失敗として complete=false
// 3. 型が CFString でなければ値なし（ただし complete=true。型違いは一時的な失敗ではない）
// 4. wrap_under_create_rule で所有権を引き取り、Rust の String に変換（スコープ終了時に自動 CFRelease）
pub unsafe fn copy_string_attr_with_status(
    element: AXUIElementRef,
    attr_name: &str,
) -> CopiedAXAttribute<String> {
    let attr = CFStr::new(attr_name);
    let mut value: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value);
    if err != kAXErrorSuccess {
        return CopiedAXAttribute {
            value: None,
            complete: attribute_error_is_complete(attr_name, err),
        };
    }
    if value.is_null() {
        return CopiedAXAttribute {
            value: None,
            complete: null_value_incomplete(attr_name),
        };
    }
    let cf_string_type_id = CFStr::type_id();
    if core_foundation::base::CFGetTypeID(value) != cf_string_type_id {
        CFRelease(value);
        return CopiedAXAttribute {
            value: None,
            complete: true,
        };
    }
    let s = CFStr::wrap_under_create_rule(value as _);
    CopiedAXAttribute {
        value: Some(s.to_string()),
        complete: true,
    }
}

/// Copy a numeric attribute from an AX element as an `f64`. Returns `None` on
/// any error or if the attribute is not a `CFNumber`. SwiftUI sliders expose a
/// readable numeric `AXValue` even when that value is not settable — this lets
/// the stepping fallback read the control's current position for feedback.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// AX 要素の数値属性を `f64` としてコピーする。エラー時、または属性が `CFNumber` でない場合
/// は `None` を返す。SwiftUI のスライダーは、値を直接設定できなくても数値の `AXValue` を
/// 読み取れる。段階的に値を増減させる代替経路で現在位置を確認するために使う。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn copy_number_attr(element: AXUIElementRef, attr_name: &str) -> Option<f64> {
    copy_number_attr_with_status(element, attr_name).value
}

pub unsafe fn copy_number_attr_with_status(
    element: AXUIElementRef,
    attr_name: &str,
) -> CopiedAXAttribute<f64> {
    use core_foundation::number::CFNumber;
    let attr = CFStr::new(attr_name);
    let mut value: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value);
    if err != kAXErrorSuccess {
        return CopiedAXAttribute {
            value: None,
            complete: attribute_error_is_complete(attr_name, err),
        };
    }
    if value.is_null() {
        return CopiedAXAttribute {
            value: None,
            complete: null_value_incomplete(attr_name),
        };
    }
    let cf_number_type_id = CFNumber::type_id();
    if core_foundation::base::CFGetTypeID(value) != cf_number_type_id {
        CFRelease(value);
        return CopiedAXAttribute {
            value: None,
            complete: true,
        };
    }
    let n = CFNumber::wrap_under_create_rule(value as _);
    CopiedAXAttribute {
        value: n.to_f64(),
        complete: true,
    }
}

/// Copy a boolean attribute from an AX element. Returns `None` on any error
/// or if the attribute is neither a `CFBoolean` nor a `CFNumber` (some apps
/// report AXEnabled/AXSelected as a 0/1 CFNumber instead of a CFBoolean).
///
/// # Safety
///
/// `element` must be a valid Accessibility object reference for the duration
/// of this call.
///
/// AX 要素の真偽値属性をコピーする。エラー時、または属性が `CFBoolean` と
/// `CFNumber` のいずれでもない場合は `None` を返す。一部のアプリは AXEnabled
/// や AXSelected を CFBoolean でなく、0 または 1 の CFNumber として公開する。
///
/// 呼び出し中、`element` は有効なアクセシビリティオブジェクトへの参照でなければならない。
pub unsafe fn copy_bool_attr(element: AXUIElementRef, attr_name: &str) -> Option<bool> {
    copy_bool_attr_with_status(element, attr_name).value
}

pub unsafe fn copy_bool_attr_with_status(
    element: AXUIElementRef,
    attr_name: &str,
) -> CopiedAXAttribute<bool> {
    use core_foundation::boolean::CFBoolean;
    use core_foundation::number::CFNumber;
    let attr = CFStr::new(attr_name);
    let mut value: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value);
    if err != kAXErrorSuccess {
        return CopiedAXAttribute {
            value: None,
            complete: attribute_error_is_complete(attr_name, err),
        };
    }
    if value.is_null() {
        return CopiedAXAttribute {
            value: None,
            complete: null_value_incomplete(attr_name),
        };
    }
    let type_id = core_foundation::base::CFGetTypeID(value);
    if type_id == CFBoolean::type_id() {
        let b = CFBoolean::wrap_under_create_rule(value as _);
        return CopiedAXAttribute {
            value: Some(b.into()),
            complete: true,
        };
    }
    if type_id == CFNumber::type_id() {
        let n = CFNumber::wrap_under_create_rule(value as _);
        return CopiedAXAttribute {
            value: n.to_f64().map(|f| f != 0.0),
            complete: true,
        };
    }
    CFRelease(value);
    CopiedAXAttribute {
        value: None,
        complete: true,
    }
}

/// A copied AX attribute represented for both existing string-only consumers
/// and the wider structured control-state response.
///
/// 既存の文字列専用の利用側と、より多くの型を扱う構造化
/// 制御状態の応答の両方で使える、コピー済みの AX 属性。
#[derive(Debug, PartialEq, Eq)]
pub struct StringishAttrValue {
    /// Present only when the source value was a CFString.
    ///
    /// 元の値が CFString の場合だけ格納する。
    pub string_value: Option<String>,
    /// CFString as-is, CFNumber as text, or CFBoolean as `"1"` / `"0"`.
    ///
    /// CFString はそのまま、CFNumber は文字列化し、
    /// CFBoolean は `"1"` または `"0"` として返す。
    pub state_value: String,
}

/// Convert a borrowed CF value without taking ownership of it.
///
/// 借用した CF 値の所有権を引き受けずに変換する。
unsafe fn coerce_stringish_value(value: CFTypeRef) -> Option<StringishAttrValue> {
    use core_foundation::boolean::CFBoolean;
    use core_foundation::number::CFNumber;
    let type_id = core_foundation::base::CFGetTypeID(value);
    if type_id == CFStr::type_id() {
        let string = CFStr::wrap_under_get_rule(value as _).to_string();
        return Some(StringishAttrValue {
            string_value: Some(string.clone()),
            state_value: string,
        });
    }
    if type_id == CFNumber::type_id() {
        let n = CFNumber::wrap_under_get_rule(value as _);
        let f = n.to_f64()?;
        let state_value = if f == f.trunc() && f.abs() < 1e15 {
            format!("{}", f as i64)
        } else {
            format!("{f}")
        };
        return Some(StringishAttrValue {
            string_value: None,
            state_value,
        });
    }
    if type_id == CFBoolean::type_id() {
        let b = CFBoolean::wrap_under_get_rule(value as _);
        return Some(StringishAttrValue {
            string_value: None,
            state_value: if bool::from(b) {
                "1".into()
            } else {
                "0".into()
            },
        });
    }
    None
}

/// Copy an attribute that may be a `CFString`, `CFNumber`, or `CFBoolean`.
///
/// The returned pair lets the tree walker preserve its historical CFString-only
/// markdown while using the same single AX read for structured control state.
/// Numbers render without a trailing `.0` when integral (`8`, not `8.0`), and
/// booleans render as `1`/`0` to match AppKit's two-state controls.
///
/// # Safety
///
/// `element` must be a valid Accessibility object reference for the duration
/// of this call.
///
/// `CFString`、`CFNumber`、`CFBoolean` のいずれかの値を持つ属性をコピーする。
///
/// 2種類の値を返すことで、走査側は従来の CFString 専用 Markdown を保ちつつ、同じ1回の
/// AX 読み取りで構造化された状態も取得できる。数値が整数なら末尾の `.0` を省き、`8.0` で
/// なく `8` と表示する。真偽値は AppKit の2状態コントロールに合わせて `1` と `0` で表す。
///
/// 呼び出し中、`element` は有効なアクセシビリティオブジェクトへの参照でなければならない。
pub unsafe fn copy_stringish_attr(
    element: AXUIElementRef,
    attr_name: &str,
) -> Option<StringishAttrValue> {
    copy_stringish_attr_with_status(element, attr_name).value
}

// 【補足】値を 1 回だけ読み、型に応じて StringishAttrValue に変換する。読み取った CF 値は
// coerce_stringish_value が借用で変換した後、ここで CFRelease する。
pub unsafe fn copy_stringish_attr_with_status(
    element: AXUIElementRef,
    attr_name: &str,
) -> CopiedAXAttribute<StringishAttrValue> {
    let attr = CFStr::new(attr_name);
    let mut value: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value);
    if err != kAXErrorSuccess {
        return CopiedAXAttribute {
            value: None,
            complete: attribute_error_is_complete(attr_name, err),
        };
    }
    if value.is_null() {
        return CopiedAXAttribute {
            value: None,
            complete: null_value_incomplete(attr_name),
        };
    }
    let result = coerce_stringish_value(value);
    CFRelease(value);
    CopiedAXAttribute {
        value: result,
        complete: true,
    }
}

/// Get the action names for an AX element.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// AX 要素で利用可能なアクションの名前を取得する。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn copy_action_names(element: AXUIElementRef) -> Vec<String> {
    copy_action_names_with_status(element).actions
}

// 【補足】アクション名一覧（例: AXPress, AXShowMenu）と、その読み取りが完全かどうか。
pub struct CopiedAXActions {
    pub actions: Vec<String>,
    pub complete: bool,
}

pub unsafe fn copy_action_names_with_status(element: AXUIElementRef) -> CopiedAXActions {
    let mut names: CFArrayRef = std::ptr::null_mut();
    let err = AXUIElementCopyActionNames(element, &mut names);
    if err != kAXErrorSuccess {
        return CopiedAXActions {
            actions: Vec::new(),
            complete: attribute_error_is_complete("AXActionNames", err),
        };
    }
    if names.is_null() {
        return CopiedAXActions {
            actions: Vec::new(),
            complete: null_value_incomplete("AXActionNames"),
        };
    }
    // Use CFArray<CFStr> (the typed wrapper) to satisfy FromVoid bound.
    // FromVoid の型境界を満たすように、型付きのラッパー CFArray<CFStr> を使う。
    let arr = CFArray::<CFStr>::wrap_under_create_rule(names);
    let mut actions = Vec::with_capacity(usize::try_from(arr.len()).unwrap_or_default());
    let mut complete = true;
    for index in 0..arr.len() {
        match arr.get(index) {
            Some(action) => actions.push(action.to_string()),
            None => {
                note_incomplete("AXActionNames", "missing array item");
                complete = false;
            }
        }
    }
    CopiedAXActions { actions, complete }
}

/// Read the on-screen center of an AX element (AXPosition + AXSize → center).
/// Returns `(cx, cy)` in screen coordinates, or `None` if either attribute
/// is unavailable or the element has zero size.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// AXPosition と AXSize から AX 要素の中心を求め、画面座標系の `(cx, cy)` を返す。
/// どちらかの属性が取得できないか、要素サイズが 0 の場合は `None` を返す。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn element_screen_center(element: AXUIElementRef) -> Option<(f64, f64)> {
    element_screen_rect(element).map(|[x, y, width, height]| (x + width / 2.0, y + height / 2.0))
}

/// Read the on-screen bounding rect of an AX element.
/// Returns `[x, y, width, height]` in screen coordinates (top-left origin), or `None`.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// AX 要素の画面上の境界矩形を読み、左上を原点とする
/// 画面座標系の `[x, y, width, height]`、または `None` を返す。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn element_screen_rect(element: AXUIElementRef) -> Option<[f64; 4]> {
    element_screen_rect_with_status(element).value
}

/// Read the bounding rect while distinguishing a stable missing/unsupported
/// attribute from a transient native read failure. Revision capture must never
/// retain the latter as if a frame had genuinely disappeared.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// 境界矩形を読み取る際、属性が恒常的に存在しない／未対応の場合と、
/// 一時的なネイティブ読み取りの失敗を区別する。リビジョンを記録するとき、
/// 一時的な失敗をフレームがなくなったこととして保存してはならない。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn element_screen_rect_with_status(
    element: AXUIElementRef,
) -> CopiedAXAttribute<[f64; 4]> {
    // 【補足】AXPosition（左上座標）と AXSize（幅・高さ）を順に読み、[x, y, 幅, 高さ] を返す。
    // どちらも AXValue という「型付きの値の箱」に入っているので、型を確認してから中身を取り出す。
    // 幅か高さが 1 未満の要素は画面上に実体がないとみなし、値なし（complete=true）にする。
    // AXPosition → CGPoint
    // AXPosition を CGPoint として読み取る。
    let pos_attr = CFStr::new("AXPosition");
    let mut pos_ref: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(element, pos_attr.as_concrete_TypeRef(), &mut pos_ref);
    if err != kAXErrorSuccess {
        return CopiedAXAttribute {
            value: None,
            complete: attribute_error_is_complete("AXPosition", err),
        };
    }
    if pos_ref.is_null() {
        return CopiedAXAttribute {
            value: None,
            complete: {
                note_incomplete("AXFrame", "null or undecodable value");
                false
            },
        };
    }
    if core_foundation::base::CFGetTypeID(pos_ref) != AXValueGetTypeID()
        || AXValueGetType(pos_ref as AXValueRef) != kAXValueCGPointType
    {
        CFRelease(pos_ref);
        return CopiedAXAttribute {
            value: None,
            complete: true,
        };
    }
    let mut pos = CGPointValue { x: 0.0, y: 0.0 };
    let ok = AXValueGetValue(
        pos_ref as AXValueRef,
        kAXValueCGPointType,
        &mut pos as *mut _ as *mut std::ffi::c_void,
    );
    CFRelease(pos_ref);
    if !ok {
        return CopiedAXAttribute {
            value: None,
            complete: {
                note_incomplete("AXFrame", "null or undecodable value");
                false
            },
        };
    }

    // AXSize → CGSize
    // AXSize を CGSize として読み取る。
    let sz_attr = CFStr::new("AXSize");
    let mut sz_ref: CFTypeRef = std::ptr::null();
    let err2 = AXUIElementCopyAttributeValue(element, sz_attr.as_concrete_TypeRef(), &mut sz_ref);
    if err2 != kAXErrorSuccess {
        return CopiedAXAttribute {
            value: None,
            complete: attribute_error_is_complete("AXSize", err2),
        };
    }
    if sz_ref.is_null() {
        return CopiedAXAttribute {
            value: None,
            complete: {
                note_incomplete("AXFrame", "null or undecodable value");
                false
            },
        };
    }
    if core_foundation::base::CFGetTypeID(sz_ref) != AXValueGetTypeID()
        || AXValueGetType(sz_ref as AXValueRef) != kAXValueCGSizeType
    {
        CFRelease(sz_ref);
        return CopiedAXAttribute {
            value: None,
            complete: true,
        };
    }
    let mut sz = CGSizeValue {
        width: 0.0,
        height: 0.0,
    };
    let ok2 = AXValueGetValue(
        sz_ref as AXValueRef,
        kAXValueCGSizeType,
        &mut sz as *mut _ as *mut std::ffi::c_void,
    );
    CFRelease(sz_ref);
    if !ok2 {
        return CopiedAXAttribute {
            value: None,
            complete: {
                note_incomplete("AXFrame", "null or undecodable value");
                false
            },
        };
    }
    if sz.width < 1.0 || sz.height < 1.0 {
        return CopiedAXAttribute {
            value: None,
            complete: true,
        };
    }

    CopiedAXAttribute {
        value: Some([pos.x, pos.y, sz.width, sz.height]),
        complete: true,
    }
}

/// Get the focused UI element of a running application by pid.
/// Returns a retained `AXUIElementRef` that the caller must release, or `None`.
///
/// # Safety
///
/// The caller must release any returned element exactly once with `CFRelease`.
///
/// 指定 PID のアプリケーションでフォーカス中の UI 要素を取得する。参照を
/// 保持した `AXUIElementRef`、または `None` を返す。返された要素は呼び出し元が解放する。
///
/// 返された各要素は、呼び出し元が `CFRelease` で必ず1回だけ解放する。
pub unsafe fn focused_element_of_pid(pid: i32) -> Option<AXUIElementRef> {
    let app = AXUIElementCreateApplication(pid);
    if app.is_null() {
        return None;
    }
    let _ = AXUIElementSetMessagingTimeout(app, 0.1);
    let attr = CFStr::new("AXFocusedUIElement");
    let mut value: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(app, attr.as_concrete_TypeRef(), &mut value);
    CFRelease(app as CFTypeRef);
    if err != kAXErrorSuccess || value.is_null() {
        return None;
    }
    let ax_type_id = AXUIElementGetTypeID();
    if core_foundation::base::CFGetTypeID(value) != ax_type_id {
        CFRelease(value);
        return None;
    }
    // Already retained by CopyAttributeValue — hand the raw pointer to the caller.
    // CopyAttributeValue がすでに参照を保持しているため、
    // 生ポインターをそのまま呼び出し元へ渡す。
    Some(value as AXUIElementRef)
}

/// The process implementing an AX proxy, which can differ from its public owner.
///
/// AX プロキシを実装しているプロセス。公開されている所有プロセスと異なる場合がある。
pub(crate) unsafe fn actual_pid_of_element(
    element: AXUIElementRef,
) -> Result<Option<i32>, AXError> {
    // 【補足】非公開 API _AXUIElementGetActualPid を dlsym で実行時に探して呼ぶ（存在しない OS では Ok(None)）。
    // 見つけた関数ポインタは OnceLock に 1 回だけ保存して使い回す。transmute は生ポインタを関数ポインタ型に
    // 読み替える操作で、型安全性を開発者が保証する必要がある。
    // 呼び出し元: exact_target.rs の keyboard_recipient_pid()（保存パネル等の補助プロセス判定）。
    type GetActualPid = unsafe extern "C" fn(AXUIElementRef, *mut i32) -> AXError;
    static GET: std::sync::OnceLock<Option<GetActualPid>> = std::sync::OnceLock::new();
    let Some(get) = *GET.get_or_init(|| {
        let symbol = libc::dlsym(libc::RTLD_DEFAULT, c"_AXUIElementGetActualPid".as_ptr());
        (!symbol.is_null()).then(|| std::mem::transmute::<*mut c_void, GetActualPid>(symbol))
    }) else {
        return Ok(None);
    };
    let mut pid = 0;
    let error = get(element, &mut pid);
    if error != kAXErrorSuccess {
        Err(error)
    } else if pid <= 0 {
        Err(kAXErrorFailure)
    } else {
        Ok(Some(pid))
    }
}

/// Return the CGWindowID of the application's focused AX window.
///
/// This is a narrow read-only proof used before global keyboard delivery: an
/// already focused exact window must not be re-activated, because doing so can
/// make a focus-proxy renderer drop its current key target.
///
/// アプリケーション内でフォーカスされた AX ウィンドウの CGWindowID を返す。
///
/// グローバルなキーボード入力の前に対象を確認するための、限定された読み取り専用の
/// 照合。指定したウィンドウがすでにフォーカスされていれば、再度アクティブにしない。
/// 再アクティブ化すると、フォーカスを代理するレンダラーが現在のキー入力先を失うことがある。
pub fn focused_window_id_of_pid(pid: i32) -> Option<u32> {
    unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            return None;
        }
        let _ = AXUIElementSetMessagingTimeout(app, 0.1);
        let window = copy_element_attr(app, "AXFocusedWindow");
        CFRelease(app as CFTypeRef);
        let window = window?;
        let window_id = ax_get_window_id(window);
        CFRelease(window as CFTypeRef);
        window_id
    }
}

// 【補足】アプリの「操作対象にすべきウィンドウ」の ID を返す（待機なし版）。
pub fn app_window_id_of_pid(pid: i32) -> Option<u32> {
    app_window_id_of_pid_with_readiness(pid, None)
}

// 【補足】ウィンドウ ID が指定されなかったときに、アプリの対象ウィンドウを決める。手順:
// 1. Chromium 系ならアクセシビリティを有効化（必要なら期限まで待つ。enablement.rs）
// 2. AXFocusedWindow → AXMainWindow の順に試し、ID を確定できればそれを返す
// 3. だめなら AXWindows 全体を調べ、候補がちょうど 1 つの場合だけ返す（複数なら推測せず None）
// タイムアウトを 2 秒と長めにしているのは、起動直後など応答の遅いアプリを待つため【推測】。
pub(crate) fn app_window_id_of_pid_with_readiness(
    pid: i32,
    readiness_deadline: Option<std::time::Instant>,
) -> Option<u32> {
    unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            return None;
        }
        let _ = AXUIElementSetMessagingTimeout(app, 2.0);
        super::enablement::ensure_chromium_ax_enabled(pid, app, readiness_deadline);
        let _ = AXUIElementSetMessagingTimeout(app, 2.0);
        for attribute in ["AXFocusedWindow", "AXMainWindow"] {
            let selection = copy_element_attr_with_status(app, attribute);
            if let Some(window) = selection.value {
                let id = app_target_window_id(window);
                CFRelease(window as CFTypeRef);
                if id.is_some() {
                    CFRelease(app as CFTypeRef);
                    return id;
                }
            }
        }
        let windows = copy_ax_windows_with_status(app);
        let mut resolved = Vec::new();
        if windows.complete {
            for window in &windows.elements {
                if let Some(id) = app_target_window_id(*window) {
                    if !resolved.contains(&id) {
                        resolved.push(id);
                    }
                }
            }
        }
        for window in windows.elements {
            CFRelease(window as CFTypeRef);
        }
        CFRelease(app as CFTypeRef);
        if resolved.len() == 1 {
            resolved.pop()
        } else {
            None
        }
    }
}

unsafe fn app_target_window_id(window: AXUIElementRef) -> Option<u32> {
    app_target_window_id_with_proven_root(window, None)
}

// 【補足】ウィンドウに付いたシート（保存ダイアログ等）が 1 つあればシートの ID を優先して返す
// （ユーザーが今操作すべきなのはシートのため）。シートが 2 つ以上・探索が不完全なら None。
// proven_root（PID とウィンドウ ID がすでに確認済み）が渡された場合は、その PID と一致するものだけを認める。
pub(crate) unsafe fn app_target_window_id_with_proven_root(
    window: AXUIElementRef,
    proven_root: Option<(i32, u32)>,
) -> Option<u32> {
    let _ = AXUIElementSetMessagingTimeout(window, 2.0);
    let (sheets, complete) = super::sheets::copy_attached_sheets(&[window]);
    if !complete || sheets.len() > 1 {
        return None;
    }
    if let Some(sheet) = sheets.first() {
        if let Some(id) = sheet.window_id {
            if let Some(info) = crate::windows::window_info_by_id(id) {
                if proven_root.is_none_or(|(pid, _)| info.pid == pid) {
                    return Some(id);
                }
            }
        }
        if proven_root.is_some() {
            return None;
        }
    }
    if let Some((pid, id)) = proven_root {
        return crate::windows::window_info_by_id(id)
            .filter(|info| info.pid == pid)
            .map(|_| id);
    }
    ax_get_window_id(window).filter(|id| crate::windows::window_info_by_id(*id).is_some())
}

// 【補足】以下 3 つは、AXWindows 一覧に現れないウィンドウ（別の Space にあるウィンドウなど）を
// 非公開 API _AXUIElementCreateWithRemoteToken で直接作り出すための補助。
// トークンは 20 バイト: [0..4] PID、[4..8] 0 埋め、[8..12] 固定のマジック値 'coco'、[12..20] 要素 ID。
// このレイアウトは非公開 API の仕様に合わせたもので、テスト remote_window_token_matches_... で固定している。
type CreateWithRemoteToken = unsafe extern "C" fn(CFDataRef) -> AXUIElementRef;

fn remote_token_creator() -> Option<CreateWithRemoteToken> {
    static CREATOR: std::sync::OnceLock<Option<CreateWithRemoteToken>> = std::sync::OnceLock::new();
    *CREATOR.get_or_init(|| unsafe {
        let symbol = libc::dlsym(
            libc::RTLD_DEFAULT,
            c"_AXUIElementCreateWithRemoteToken".as_ptr(),
        );
        (!symbol.is_null())
            .then(|| std::mem::transmute::<*mut c_void, CreateWithRemoteToken>(symbol))
    })
}

fn remote_window_token(pid: i32, element_id: u64) -> [u8; 20] {
    let mut token = [0; 20];
    token[..4].copy_from_slice(&pid.to_ne_bytes());
    token[8..12].copy_from_slice(&0x636f636fi32.to_ne_bytes());
    token[12..].copy_from_slice(&element_id.to_ne_bytes());
    token
}

unsafe fn set_remote_probe_timeout(element: AXUIElementRef, deadline: Instant) -> bool {
    let remaining = deadline.saturating_duration_since(Instant::now());
    !remaining.is_zero()
        && AXUIElementSetMessagingTimeout(
            element,
            remaining.min(Duration::from_millis(50)).as_secs_f32(),
        ) == kAXErrorSuccess
}

/// Recover one omitted AXWindow with exact process and SPI window identity.
/// The caller owns the returned retain and must restore its normal AX timeout.
///
/// 対象プロセスと SPI のウィンドウ識別情報が正確に一致する、一覧から
/// 欠落した1つの AXWindow を復元する。参照の所有権は呼び出し元に
/// 移り、呼び出し元が通常の AX タイムアウトに戻す必要がある。
pub(crate) unsafe fn copy_remote_window_for_id(
    pid: i32,
    window_id: u32,
    caller_deadline: Option<Instant>,
) -> Option<AXUIElementRef> {
    // 【補足】処理の流れ:
    // 1. 300ms（呼び出し元の期限がより早ければそちら）を上限とする
    // 2. WindowServer 上のウィンドウ情報で、PID 一致・通常レイヤー（0）・現在の Space 上で非表示
    //    （＝AX 一覧から漏れる典型的な状況）であることを確認する
    // 3. 要素 ID を 0〜1999 まで総当たりでトークン化して要素を作り、
    //    AXWindow であること・PID 一致・_AXUIElementGetWindow のウィンドウ ID 一致をすべて確認する
    // 4. 最後にもう一度 WindowServer 情報が変わっていないか確かめてから返す
    let probe_deadline = Instant::now() + Duration::from_millis(300);
    let deadline = caller_deadline.map_or(probe_deadline, |limit| limit.min(probe_deadline));
    if Instant::now() >= deadline || pid <= 0 || window_id == 0 {
        return None;
    }
    let info = crate::windows::window_info_by_id(window_id)?;
    if info.pid != pid || info.layer != 0 {
        return None;
    }
    match crate::windows::window_on_current_space_by_id(window_id) {
        Some(false) => {}
        Some(true) if !info.is_on_screen => {}
        _ => return None,
    }
    let create = remote_token_creator()?;
    for element_id in 0..2000 {
        if Instant::now() >= deadline {
            break;
        }
        let token = CFData::from_buffer(&remote_window_token(pid, element_id));
        let element = create(token.as_concrete_TypeRef());
        if element.is_null() {
            continue;
        }
        let mut owner = 0;
        let mut mapped_window = 0;
        let exact = core_foundation::base::CFGetTypeID(element as CFTypeRef)
            == AXUIElementGetTypeID()
            && set_remote_probe_timeout(element, deadline)
            && copy_string_attr(element, "AXRole").as_deref() == Some("AXWindow")
            && set_remote_probe_timeout(element, deadline)
            && AXUIElementGetPid(element, &mut owner) == kAXErrorSuccess
            && owner == pid
            && set_remote_probe_timeout(element, deadline)
            && _AXUIElementGetWindow(element, &mut mapped_window) == kAXErrorSuccess
            && mapped_window == window_id
            && Instant::now() < deadline;
        if exact
            && crate::windows::window_info_by_id(window_id)
                .is_some_and(|current| current.pid == pid && current.layer == 0)
            && Instant::now() < deadline
        {
            return Some(element);
        }
        CFRelease(element as CFTypeRef);
    }
    None
}

/// The returned menu-bar item owns its retain. Only an explicitly selected
/// item with a visible submenu establishes menu context; cached children of a
/// closed menu do not.
///
/// 返されるメニューバーの項目は自身の参照を所有する。明示的に選択され、
/// サブメニューが表示されている項目だけを、現在のメニューと判定する。
/// 閉じたメニューのキャッシュ済みの子要素では、この判定を満たさない。
pub unsafe fn copy_open_menu_context(app: AXUIElementRef) -> (Option<AXUIElementRef>, bool) {
    let (bar, complete) = copy_selected_menu_bar_item(app);
    if bar.is_some() || !complete {
        return (bar, complete);
    }
    let mut pid = 0;
    if AXUIElementGetPid(app, &mut pid) == kAXErrorSuccess {
        let Some(menu) = super::menu::copy_current(pid) else {
            return (None, true);
        };
        let (visible, complete) = menu_visibility(menu);
        if visible && complete {
            (Some(menu), true)
        } else {
            CFRelease(menu as CFTypeRef);
            (None, complete)
        }
    } else {
        (None, false)
    }
}

// 【補足】メニューバーのうち「選択中（AXSelected）で、かつ表示中のサブメニューを持つ」項目を 1 つ探す。
// 条件を満たす項目が 1 つだけで、読み取りがすべて完全なときに限り返す。0 個なら (None, true)、
// 複数や不完全なら曖昧として (None, false) を返し、理由を記録する。
unsafe fn copy_selected_menu_bar_item(app: AXUIElementRef) -> (Option<AXUIElementRef>, bool) {
    let bar = copy_element_attr_with_status(app, "AXMenuBar");
    let Some(bar_element) = bar.value else {
        return (None, bar.complete);
    };
    let _ = AXUIElementSetMessagingTimeout(bar_element, 0.1);
    let items = copy_children_with_status(bar_element);
    CFRelease(bar_element as CFTypeRef);
    let mut complete = items.complete;
    let mut selected = Vec::new();
    for item in items.elements {
        let _ = AXUIElementSetMessagingTimeout(item, 0.1);
        let read = copy_bool_attr_with_status(item, "AXSelected");
        complete &= read.complete;
        if read.value == Some(true) {
            let children = copy_children_with_status(item);
            complete &= children.complete;
            let mut visible = false;
            for child in children.elements {
                let role = copy_string_attr_with_status(child, "AXRole");
                complete &= role.complete;
                if role.value.as_deref() == Some("AXMenu") {
                    let (open, menu_complete) = menu_visibility(child);
                    visible |= open;
                    complete &= menu_complete;
                }
                CFRelease(child as CFTypeRef);
            }
            if visible {
                selected.push(item);
                continue;
            }
        }
        CFRelease(item as CFTypeRef);
    }
    if complete && selected.len() == 1 {
        (selected.pop(), true)
    } else {
        complete &= selected.len() <= 1;
        for item in selected {
            CFRelease(item as CFTypeRef);
        }
        if !complete {
            note_incomplete("AXMenuBar", "menu context unavailable or ambiguous");
        }
        (None, complete)
    }
}

// 【補足】メニューが実際に開いて表示されているか（AXVisibleChildren があるか、なければ画面上の矩形が
// 取れるか）を判定する。戻り値は (表示中か, 読み取りが完全か)。
unsafe fn menu_visibility(menu: AXUIElementRef) -> (bool, bool) {
    let _ = AXUIElementSetMessagingTimeout(menu, 0.1);
    let children = copy_element_array_attr(menu, "AXVisibleChildren");
    let visible = !children.elements.is_empty();
    for child in children.elements {
        CFRelease(child as CFTypeRef);
    }
    if visible && children.complete {
        return (true, true);
    }
    let frame = element_screen_rect_with_status(menu);
    (frame.value.is_some(), children.complete && frame.complete)
}

/// Get the children of an AX element.
///
/// # Safety
///
/// `element` must be valid, and the caller must release every returned element.
///
/// AX 要素の子要素を取得する。
///
/// `element` が有効であること。返された要素はすべて呼び出し元が解放する。
///
/// 【注意: 実装との差異】この説明は子要素の取得（copy_children_with_status）についてのものだが、
/// 実際に付いているのは結果を表す構造体 CopiedAXElements（elements: 参照保持済みの要素一覧、
/// complete: 読み取りが完全か）である。
pub struct CopiedAXElements {
    pub elements: Vec<AXUIElementRef>,
    pub complete: bool,
}

// 【補足】要素の配列を値に持つ属性（AXChildren, AXWindows, AXVisibleChildren など）を読む共通処理。
// - 属性なし・未対応は「空で完全」
// - エラーや null、配列でない値は「不完全」
// - 配列内に AX 要素でないものが混じっていれば、それを飛ばして「不完全」とする
// 返す各要素は CFRetain 済みなので、呼び出し側が CFRelease する（配列自体はスコープ終了で解放）。
unsafe fn copy_element_array_attr(element: AXUIElementRef, attr_name: &str) -> CopiedAXElements {
    let attr = CFStr::new(attr_name);
    let mut value: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value);
    if matches!(err, kAXErrorNoValue | kAXErrorAttributeUnsupported) {
        return CopiedAXElements {
            elements: Vec::new(),
            complete: true,
        };
    }
    if err != kAXErrorSuccess || value.is_null() {
        return CopiedAXElements {
            elements: Vec::new(),
            complete: {
                note_incomplete(
                    attr_name,
                    if err != kAXErrorSuccess {
                        "ax_error on element array"
                    } else {
                        "null or non-array value"
                    },
                );
                false
            },
        };
    }
    let cf_array_type_id = CFArray::<CFTypeRef>::type_id();
    if core_foundation::base::CFGetTypeID(value) != cf_array_type_id {
        CFRelease(value);
        return CopiedAXElements {
            elements: Vec::new(),
            complete: {
                note_incomplete(
                    attr_name,
                    if err != kAXErrorSuccess {
                        "ax_error on element array"
                    } else {
                        "null or non-array value"
                    },
                );
                false
            },
        };
    }
    let arr = CFArray::<CFTypeRef>::wrap_under_create_rule(value as _);
    let ax_type_id = AXUIElementGetTypeID();
    let mut elements = Vec::with_capacity(usize::try_from(arr.len()).unwrap_or_default());
    let mut complete = true;
    for index in 0..arr.len() {
        let Some(item) = arr.get(index) else {
            complete = false;
            continue;
        };
        let item = *item;
        if core_foundation::base::CFGetTypeID(item) != ax_type_id {
            complete = false;
            continue;
        }
        CFRetain(item);
        elements.push(item as AXUIElementRef);
    }
    CopiedAXElements { elements, complete }
}

pub unsafe fn copy_children_with_status(element: AXUIElementRef) -> CopiedAXElements {
    copy_element_array_attr(element, "AXChildren")
}

pub unsafe fn copy_children(element: AXUIElementRef) -> Vec<AXUIElementRef> {
    copy_children_with_status(element).elements
}

/// Copy an AX element-valued attribute. The returned element is retained and
/// must be released by the caller.
///
/// # Safety
///
/// `element` must be valid, and the caller must release any returned element.
///
/// 値が AX 要素である属性をコピーする。参照保持済みの
/// 要素を返すため、呼び出し元が解放する。
///
/// `element` が有効であること。要素が返された場合、その参照は呼び出し元が解放する。
pub unsafe fn copy_element_attr(
    element: AXUIElementRef,
    attr_name: &str,
) -> Option<AXUIElementRef> {
    let attr = CFStr::new(attr_name);
    let mut value: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value);
    if err != kAXErrorSuccess || value.is_null() {
        return None;
    }
    if core_foundation::base::CFGetTypeID(value) != AXUIElementGetTypeID() {
        CFRelease(value);
        return None;
    }
    Some(value as AXUIElementRef)
}

// 【補足】copy_element_attr の complete 付き版。値が AX 要素以外の型だった場合も不完全として記録する
// （copy_element_attr では単に None）。
pub unsafe fn copy_element_attr_with_status(
    element: AXUIElementRef,
    attr_name: &str,
) -> CopiedAXAttribute<AXUIElementRef> {
    let attr = CFStr::new(attr_name);
    let mut value: CFTypeRef = std::ptr::null();
    let error = AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value);
    if error != kAXErrorSuccess {
        return CopiedAXAttribute {
            value: None,
            complete: attribute_error_is_complete(attr_name, error),
        };
    }
    if value.is_null() {
        return CopiedAXAttribute {
            value: None,
            complete: null_value_incomplete(attr_name),
        };
    }
    if core_foundation::base::CFGetTypeID(value) != AXUIElementGetTypeID() {
        CFRelease(value);
        note_incomplete(attr_name, "expected AX element");
        return CopiedAXAttribute {
            value: None,
            complete: false,
        };
    }
    CopiedAXAttribute {
        value: Some(value as AXUIElementRef),
        complete: true,
    }
}

/// Perform an AX action using a string attribute name.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// 文字列の属性名を使って AX アクションを実行する。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn perform_action(element: AXUIElementRef, action_name: &str) -> AXError {
    let action = CFStr::new(action_name);
    AXUIElementPerformAction(element, action.as_concrete_TypeRef())
}

/// Set an AX attribute to a CFString value.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// AX 属性に CFString 値を設定する。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn set_string_attr(element: AXUIElementRef, attr_name: &str, value: &str) -> AXError {
    let attr = CFStr::new(attr_name);
    let cf_value = CFStr::new(value);
    AXUIElementSetAttributeValue(element, attr.as_concrete_TypeRef(), cf_value.as_CFTypeRef())
}

/// Set an AX attribute to a CFNumber (double) value. Numeric controls — most
/// notably `AXSlider` (NSSlider) and `AXStepper` — expose a numeric `AXValue`
/// reject a `CFString` write — `-25200` (kAXErrorFailure, observed live on a
/// SwiftUI `AXSlider`) or `-25201` (kAXErrorIllegalArgument); only a `CFNumber`
/// is accepted. Text fields, by contrast, take a `CFString`.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// AX 属性に倍精度浮動小数点の CFNumber を設定する。`AXSlider`（NSSlider）や
/// `AXStepper` などの数値コントロールは数値の `AXValue` を公開し、`CFString` の
/// 書き込みを拒否する。SwiftUI の `AXSlider` では `-25200`（kAXErrorFailure）の
/// 実例があり、`-25201`（kAXErrorIllegalArgument）もある。受け付けるの
/// は `CFNumber` のみ。テキストフィールドは `CFString` を受け付ける。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn set_number_attr(element: AXUIElementRef, attr_name: &str, value: f64) -> AXError {
    use core_foundation::number::CFNumber;
    let attr = CFStr::new(attr_name);
    let cf_value = CFNumber::from(value);
    AXUIElementSetAttributeValue(element, attr.as_concrete_TypeRef(), cf_value.as_CFTypeRef())
}

/// Set an AX CGPoint attribute such as `AXPosition`.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// `AXPosition` など、CGPoint 型の AX 属性に値を設定する。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn set_point_attr(element: AXUIElementRef, attr_name: &str, x: f64, y: f64) -> AXError {
    let attr = CFStr::new(attr_name);
    let point = CGPointValue { x, y };
    let value = AXValueCreate(
        kAXValueCGPointType,
        &point as *const CGPointValue as *const c_void,
    );
    if value.is_null() {
        return kAXErrorFailure;
    }
    let result =
        AXUIElementSetAttributeValue(element, attr.as_concrete_TypeRef(), value as CFTypeRef);
    CFRelease(value as CFTypeRef);
    result
}

/// Set an AX CGSize attribute such as `AXSize`.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// `AXSize` など、CGSize 型の AX 属性に値を設定する。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn set_size_attr(
    element: AXUIElementRef,
    attr_name: &str,
    width: f64,
    height: f64,
) -> AXError {
    let attr = CFStr::new(attr_name);
    let size = CGSizeValue { width, height };
    let value = AXValueCreate(
        kAXValueCGSizeType,
        &size as *const CGSizeValue as *const c_void,
    );
    if value.is_null() {
        return kAXErrorFailure;
    }
    let result =
        AXUIElementSetAttributeValue(element, attr.as_concrete_TypeRef(), value as CFTypeRef);
    CFRelease(value as CFTypeRef);
    result
}

/// Set an AX attribute to a CFBoolean true value.
///
/// # Safety
///
/// `element` must be a valid, live `AXUIElementRef` for the duration of the call.
///
/// AX 属性に CFBoolean の true を設定する。
///
/// 呼び出し中、`element` は有効な `AXUIElementRef` で
/// あり、その参照が解放されていないこと。
pub unsafe fn set_bool_attr_true(element: AXUIElementRef, attr_name: &str) -> AXError {
    use core_foundation::boolean::CFBoolean;
    let attr = CFStr::new(attr_name);
    let cf_true = CFBoolean::true_value();
    AXUIElementSetAttributeValue(element, attr.as_concrete_TypeRef(), cf_true.as_CFTypeRef())
}

// 【補足】Chromium の AX 有効化の結果。ManualAccessibility = 現行方式で受理、
// EnhancedUserInterface = 旧方式で受理、NotAccepted = 拒否（ネイティブアプリや一時的なエラー）。
// enablement.rs の ensure_chromium_ax_enabled() がこの値で以降の待機方針を決める。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AccessibilityOptIn {
    ManualAccessibility,
    EnhancedUserInterface,
    NotAccepted,
}

/// Signal to a Chromium/Electron application root that a real assistive client
/// is present so it materializes its full web-content accessibility tree.
///
/// Distinguishes the modern Chromium opt-in from the legacy fallback. An
/// accepted write does not prove web-content readiness; callers decide whether
/// their observation budget permits waiting. Native apps commonly reject both.
///
/// `AXManualAccessibility` is the modern opt-in with no screen-reader side
/// effects; `AXEnhancedUserInterface` is the legacy fallback some Electron
/// builds expose instead (the modern attribute returns
/// `kAXErrorAttributeUnsupported` on those builds).
///
/// # Safety
///
/// `app_element` must be a valid, live application `AXUIElementRef`.
///
/// Chromium／Electron のアプリケーションルートに支援技術クライアントの
/// 存在を知らせ、Web コンテンツのアクセシビリティツリー全体を生成させる。
///
/// 現行 Chromium の有効化経路と旧方式の代替経路を区別する。書き込みが受理されても
/// Web コンテンツが読み取れる状態とは限らず、観測に使える時間内で待つかどうかは
/// 呼び出し元が決める。通常のネイティブアプリはどちらも拒否することが多い。
///
/// `AXManualAccessibility` はスクリーンリーダーの動作に影響を与えない現行の
/// 有効化方法。Electron の一部のビルドは代わりに旧方式の `AXEnhancedUserInterface` を
/// 公開し、現行の属性に `kAXErrorAttributeUnsupported` を返す。
///
/// `app_element` は有効で、参照が解放されていない
/// アプリケーションの `AXUIElementRef` であること。
pub(crate) unsafe fn enable_chromium_accessibility(
    app_element: AXUIElementRef,
) -> AccessibilityOptIn {
    let manual = set_bool_attr_true(app_element, "AXManualAccessibility");
    if manual == kAXErrorSuccess {
        return AccessibilityOptIn::ManualAccessibility;
    }
    if manual != kAXErrorAttributeUnsupported {
        // A transient error (e.g. timeout / app busy) rather than a hard
        // "this app has no such attribute" — don't bother with the legacy
        // fallback, and don't claim enablement happened.
        // タイムアウトやアプリのビジー状態などの一時的な失敗は、属性が存在しないことを
        // 意味しない。この場合、旧方式を試さず、有効化が完了したとも報告しない。
        return AccessibilityOptIn::NotAccepted;
    }
    if set_bool_attr_true(app_element, "AXEnhancedUserInterface") == kAXErrorSuccess {
        AccessibilityOptIn::EnhancedUserInterface
    } else {
        AccessibilityOptIn::NotAccepted
    }
}

/// Get the CGWindowID of an AX window element.
///
/// The private SPI is the fast path. Some native apps return a valid AX window
/// but reject that SPI, so fall back to the unique same-process WindowServer
/// window with matching AX bounds. A title match may disambiguate identical
/// bounds; otherwise the fallback refuses to guess.
///
/// # Safety
///
/// `element` must be a valid, live window `AXUIElementRef`.
///
/// AX ウィンドウ要素から CGWindowID を取得する。
///
/// まず非公開 SPI を使う。有効な AX ウィンドウが取得できても SPI を
/// 拒否するネイティブアプリがあるため、その場合は同じプロセスで AX 境界と
/// 一致する唯一の WindowServer ウィンドウを使う。境界が同じ候補はタイトルの
/// 一致で特定できる場合がある。それでも一意に決まらなければ推測しない。
///
/// `element` は有効で、参照が解放されていないウィンドウの `AXUIElementRef` であること。
pub unsafe fn ax_get_window_id(element: AXUIElementRef) -> Option<u32> {
    let mut wid: u32 = 0;
    let err = _AXUIElementGetWindow(element, &mut wid);
    if err == kAXErrorSuccess && wid != 0 {
        return Some(wid);
    }

    let mut pid = 0;
    if AXUIElementGetPid(element, &mut pid) != kAXErrorSuccess || pid <= 0 {
        return None;
    }
    let frame = element_screen_rect(element)?;
    let title = copy_string_attr(element, "AXTitle");
    crate::windows::match_ax_window(
        pid,
        title.as_deref(),
        frame,
        &crate::windows::all_windows_any_layer(),
    )
}

/// Read the `AXWindows` attribute of an application element.
/// Unlike `AXChildren`, this returns the window list regardless of whether
/// the app is frontmost. Returns a Vec of retained AXUIElementRefs.
///
/// # Safety
///
/// `element` must be valid, and the caller must release every returned element.
///
/// アプリケーション要素の `AXWindows` 属性を読む。`AXChildren` と
/// 異なり、アプリが最前面にあるかどうかに関係なくウィンドウ一覧を
/// 返す。結果は参照を保持した AXUIElementRef のベクター。
///
/// `element` が有効であること。返された要素はすべて呼び出し元が解放する。
pub unsafe fn copy_ax_windows(element: AXUIElementRef) -> Vec<AXUIElementRef> {
    copy_ax_windows_with_status(element).elements
}

pub unsafe fn copy_ax_windows_with_status(element: AXUIElementRef) -> CopiedAXElements {
    copy_element_array_attr(element, "AXWindows")
}

#[cfg(test)]
mod tests {
    use super::*;
    use core_foundation::{boolean::CFBoolean, number::CFNumber};

    // 【補足】自プロセスのアプリ要素に対しては、非公開 API が無い（None）か、自分の PID を返すことを確認する。
    #[test]
    fn actual_pid_reader_preserves_a_direct_application_identity() {
        let pid = std::process::id() as i32;
        unsafe {
            let app = AXUIElementCreateApplication(pid);
            assert!(!app.is_null());
            let result = actual_pid_of_element(app);
            CFRelease(app as CFTypeRef);
            assert!(
                matches!(result, Ok(None)) || result == Ok(Some(pid)),
                "{result:?}"
            );
        }
    }

    // 【補足】リモートトークンのバイト配置（PID・0 埋め・マジック値・要素 ID）が非公開 API の想定どおりであることを固定する。
    #[test]
    fn remote_window_token_matches_the_native_unpadded_spi_layout() {
        let token = remote_window_token(0x12345678, 0x0123456789abcdef);
        assert_eq!(token.len(), 20);
        assert_eq!(
            i32::from_ne_bytes(token[0..4].try_into().unwrap()),
            0x12345678
        );
        assert_eq!(token[4..8], [0, 0, 0, 0]);
        assert_eq!(
            i32::from_ne_bytes(token[8..12].try_into().unwrap()),
            0x636f636f
        );
        assert_eq!(
            u64::from_ne_bytes(token[12..20].try_into().unwrap()),
            0x0123456789abcdef
        );
    }

    // 【補足】CFString はそのまま、CFNumber は整数なら "8"・小数なら "2.5"、CFBoolean は "1"/"0" に変換され、
    // string_value は CFString のときだけ入ることを確認する。
    #[test]
    fn stringish_value_coerces_cfstring_cfnumber_and_cfboolean() {
        let string = CFStr::new("Search");
        let integer = CFNumber::from(8.0);
        let decimal = CFNumber::from(2.5);
        let true_value = CFBoolean::true_value();
        let false_value = CFBoolean::false_value();

        let string_result = unsafe { coerce_stringish_value(string.as_CFTypeRef()) }.unwrap();
        assert_eq!(string_result.string_value.as_deref(), Some("Search"));
        assert_eq!(string_result.state_value, "Search");

        let integer_result = unsafe { coerce_stringish_value(integer.as_CFTypeRef()) }.unwrap();
        assert_eq!(integer_result.string_value, None);
        assert_eq!(integer_result.state_value, "8");

        let decimal_result = unsafe { coerce_stringish_value(decimal.as_CFTypeRef()) }.unwrap();
        assert_eq!(decimal_result.string_value, None);
        assert_eq!(decimal_result.state_value, "2.5");

        let true_result = unsafe { coerce_stringish_value(true_value.as_CFTypeRef()) }.unwrap();
        assert_eq!(true_result.string_value, None);
        assert_eq!(true_result.state_value, "1");

        let false_result = unsafe { coerce_stringish_value(false_value.as_CFTypeRef()) }.unwrap();
        assert_eq!(false_result.string_value, None);
        assert_eq!(false_result.state_value, "0");
    }

    // 【補足】「値なし」「未対応」「アプリ側の一貫した拒否（-25200）」は完全扱い、
    // 一時的なビジー（-25204）は不完全扱いになることを確認する。誤って不完全にするとツリー全体が無効になるため重要。
    #[test]
    fn stable_app_side_refusals_are_complete_transient_errors_are_not() {
        assert!(attribute_error_is_complete(
            "AXDescription",
            kAXErrorNoValue
        ));
        assert!(attribute_error_is_complete(
            "AXDescription",
            kAXErrorAttributeUnsupported
        ));
        // Observed live: TextEdit's AXDescription and SwiftUI slider value
        // writes refuse with -25200 consistently; not a mid-capture mutation.
        // 実機で確認した TextEdit の AXDescription と SwiftUI スライダーへの値の書き込みは、
        // 一貫して -25200 で拒否された。キャプチャの途中で状態が変化したことを示すものではない。
        assert!(attribute_error_is_complete(
            "AXDescription",
            kAXErrorFailure
        ));
        // -25204 kAXErrorCannotComplete: the app was busy mid-walk.
        // -25204 は kAXErrorCannotComplete。走査中にアプリがビジーだったことを示す。
        assert!(!attribute_error_is_complete("AXTitle", -25204));
    }
}
