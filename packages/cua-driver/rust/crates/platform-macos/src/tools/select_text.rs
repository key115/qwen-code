use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, OnceLock,
};

use async_trait::async_trait;
use core_foundation::{
    base::{CFGetTypeID, CFRange, CFType, TCFType},
    string::CFString,
};
use cua_driver_contract::{SelectTextInput, TextSelection};
use cua_driver_core::{
    action_record::{
        ActionEffect, ActionEvidence, ActionExecutionRecord, ActionTransport, ActualDelivery,
        EvidenceKind, RequestedDelivery,
    },
    background_input::{
        decide_background_input, BackgroundAction, BackgroundInputDecision, ExactWindowTarget,
    },
    element_token::{resolve_element_args, ResolvedElement},
    protocol::ToolResult,
    tool::{Tool, ToolDef},
    tool_args::parse_typed_projection,
};
use objc2_foundation::{NSRange, NSString, NSStringCompareOptions};
use serde_json::{json, Value};

use super::ToolState;
use crate::ax::bindings::*;

// 【補足】このファイルの役割: macOS 向け CUA ドライバーの `select_text` ツール。
// テキスト要素（element_token で指定）の中から、指定文字列（必要なら前後の文脈 prefix/suffix 付き）に
// 一意に一致する範囲を探し、AXSelectedTextRange 属性を書き込んで選択状態にする（またはカーソルを前後に置く）。
// バックグラウンドのアプリに対して、前面化やキー入力なしで「この語を選択」を実現するのが目的。
// tools/mod.rs のツール登録処理で SelectTextTool::new() として登録される。
// read_range() は pub(crate) で、他ツール（【推測】テキスト編集系）からも選択範囲の読み取りに使われる。

// 【補足】_state は現状未使用（他ツールと同じ new(state) の形をそろえるため保持）。
pub struct SelectTextTool {
    _state: Arc<ToolState>,
}

impl SelectTextTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { _state: state }
    }
}

#[async_trait]
impl Tool for SelectTextTool {
    fn def(&self) -> &ToolDef {
        static DEF: OnceLock<ToolDef> = OnceLock::new();
        DEF.get_or_init(|| {
            ToolDef::from_contract(&cua_driver_contract::tool_contract("select_text").unwrap())
        })
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let input = match parse_typed_projection::<SelectTextInput>("select_text", &args) {
            Ok(input) => input,
            Err(error) => return error,
        };
        let (pid, window_id) = match (i32::try_from(input.pid), u32::try_from(input.window_id)) {
            (Ok(pid), Ok(window)) if pid > 0 && window > 0 => (pid, window),
            _ => return refusal("invalid_arguments", "Invalid exact app window."),
        };
        if input.text.is_empty() {
            return refusal("invalid_arguments", "text must not be empty");
        }
        let resolved = match resolve_element_args(
            pid,
            None,
            Some(&input.element_token),
            None,
            Some(window_id),
            "select_text",
        ) {
            Ok(resolved) => resolved,
            Err(error) => return error,
        };
        let element_cache = crate::ax::cache::BoundElementCache::from_resolved(&resolved);
        let index = match resolved {
            ResolvedElement::Element { element_index, .. } => element_index,
            _ => {
                return refusal(
                    "invalid_arguments",
                    "An observed element token is required.",
                )
            }
        };
        let Some(element) = element_cache.get_element_retained(pid, window_id, index) else {
            return refusal(
                "stale_element",
                "The text element is stale. Observe the app again.",
            );
        };
        // 【補足】ここから先の流れ:
        //   1. PID 単位の排他ロック（lease）を取り、キャンセル検知用フラグを用意する。
        //   2. spawn_blocking のワーカーで exact-target 判定 → prepare()（一致範囲の計算）。
        //   3. 他アプリが前面なら、フォーカス奪取の抑制（focus_steal）を開始する。
        //   4. 必要なら focus_field()/click_field() でフィールドにフォーカスを当てる。
        //   5. 直前に再判定してから apply() で選択範囲を書き込み、読み戻しで検証する。
        // _cancel は invoke() の Future が破棄（MCP リクエストのキャンセル等）されたときに Drop で
        // フラグを立て、ワーカー側が check_cancelled() で途中終了できるようにする。
        let lease = super::acquire_background_mutation(pid).await;
        let cancelled = Arc::new(AtomicBool::new(false));
        let _cancel = CancelOnDrop(Arc::clone(&cancelled));
        tokio::task::spawn_blocking(move || {
            // Ownership follows the native worker even if its async caller drops.
            // 非同期の呼び出し元が破棄されても、対象の
            // 所有権はネイティブのワーカーとともに維持される。
            let (_lease, element) = (lease, element);
            let pointer = element.as_ptr() as AXUIElementRef;
            let prepared = match gate(pid, window_id, pointer, BackgroundAction::AxSemantic)
                .and_then(|()| unsafe { prepare(pointer, &input) })
            {
                Ok(prepared) => prepared,
                Err(error) => return refusal("text_selection_unavailable", &error.to_string()),
            };
            let prior = crate::apps::frontmost_pid();
            let _focus = prior.filter(|prior| *prior != pid).map(|prior| {
                crate::focus_steal::begin_suppression(Some(pid), prior, "app.selectText")
            });
            // 【補足】即時実行クロージャ `(|| { ... })()` で `?` による早期リターンをまとめ、
            // どの段階で失敗しても下の match で同じ形式のエラーに変換する。
            let result = (|| unsafe {
                check_cancelled(&cancelled)?;
                if focus_field(pointer, pid)? {
                    gate(pid, window_id, pointer, BackgroundAction::WindowPointer)?;
                    check_cancelled(&cancelled)?;
                    click_field(pointer, pid, window_id)?;
                }
                gate(pid, window_id, pointer, BackgroundAction::AxSemantic)?;
                check_cancelled(&cancelled)?;
                apply(pointer, &prepared)
            })();
            match result {
                Ok(verified) => selection_result(verified),
                Err(error) => ToolResult::error(format!(
                    "select_text failed: {error}; observe before retrying"
                ))
                .with_action_record(selection_record(false)),
            }
        })
        .await
        .unwrap_or_else(|error| ToolResult::error(format!("Text selection worker failed: {error}")))
    }
}

// 【補足】スコープを抜けると（Drop 時に）共有フラグを true にするガード。Java の
// try-finally でフラグを立てるのに近いが、Future がキャンセルされた場合も確実に呼ばれる。
struct CancelOnDrop(Arc<AtomicBool>);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

fn check_cancelled(cancelled: &AtomicBool) -> anyhow::Result<()> {
    anyhow::ensure!(
        !cancelled.load(Ordering::Acquire),
        "Text selection was cancelled"
    );
    Ok(())
}

// 【補足】ワーカースレッド内で使う同期版の可否判定。要素・ウィンドウの最新情報を集め、
// 操作種別（AxSemantic / WindowPointer）ごとにバックグラウンド操作が許されるかを判定する。
// 拒否時は "コード: 理由" のエラーにして呼び出し元の `?` で中断させる。
fn gate(
    pid: i32,
    window_id: u32,
    element: AXUIElementRef,
    action: BackgroundAction,
) -> anyhow::Result<()> {
    let facts =
        crate::ax::exact_target::gather_background_facts(pid, window_id, Some(element as usize));
    match decide_background_input(ExactWindowTarget { pid, window_id }, &facts, action) {
        BackgroundInputDecision::Execute { .. } => Ok(()),
        BackgroundInputDecision::Refuse(refusal) => {
            anyhow::bail!("{}: {}", refusal.code, refusal.reason)
        }
    }
}

fn refusal(code: &str, message: &str) -> ToolResult {
    ToolResult::error(message).with_structured(json!({"code":code,"effect":"refused"}))
}

// 【補足】操作の実行記録（ActionExecutionRecord）を作る。読み戻しで一致を確認できた場合だけ
// Confirmed とし、証拠（evidence）として AccessibilityReadback を添える。
fn selection_record(verified: bool) -> ActionExecutionRecord {
    let mut record = ActionExecutionRecord::new(
        if verified {
            ActionEffect::Confirmed
        } else {
            ActionEffect::Unverifiable
        },
        ActionTransport::MacosAxValue,
        RequestedDelivery::Background,
    );
    record.actual_delivery = Some(ActualDelivery::Background);
    if verified {
        record.evidence.push(ActionEvidence {
            kind: EvidenceKind::AccessibilityReadback,
            detail: "AXSelectedTextRange read-back matches the requested source range".into(),
        });
    }
    record
}

fn selection_result(verified: bool) -> ToolResult {
    ToolResult::text(if verified { "Text selection confirmed." } else { "Text selection sent; observe the app to confirm." })
        .with_structured(json!({"path":"ax", "verified":verified, "effect":if verified {"confirmed"} else {"unverifiable"}}))
        .with_action_record(selection_record(verified))
}

/// Foundation searches use UTF-16 and canonical Unicode matching. Advancing
/// one code unit counts overlapping occurrences instead of silently picking one.
///
/// Foundation は UTF-16 を用い、Unicode の正規等価性に基づいて検索する。コード単位で
/// 1つずつ進め、重複して現れる候補をすべて数える。最初の1つを無条件に選ばないため。
fn unique_range(
    source: &str,
    text: &str,
    prefix: Option<&str>,
    suffix: Option<&str>,
) -> Option<(usize, usize)> {
    if text.is_empty() {
        return None;
    }
    objc2::rc::autoreleasepool(|_| unsafe {
        let source = NSString::from_str(source);
        let text = NSString::from_str(text);
        let length = source.length();
        let prefix = prefix.map(NSString::from_str);
        let suffix = suffix.map(NSString::from_str);
        let mut start = 0;
        let mut found = None;
        while start < length {
            let range = source.rangeOfString_options_range(
                &text,
                NSStringCompareOptions::empty(),
                NSRange::new(start, length - start),
            );
            let end = range.location.checked_add(range.length)?;
            if range.length == 0 || end > length {
                break;
            }
            let before = prefix.as_ref().is_none_or(|prefix| {
                let count = prefix.length();
                range.location >= count
                    && source
                        .substringWithRange(NSRange::new(range.location - count, count))
                        .isEqualToString(prefix)
            });
            let after = suffix.as_ref().is_none_or(|suffix| {
                let count = suffix.length();
                count <= length - end
                    && source
                        .substringWithRange(NSRange::new(end, count))
                        .isEqualToString(suffix)
            });
            if before && after {
                if found.is_some() {
                    return None;
                }
                found = Some((range.location, range.length));
            }
            start = range.location + 1;
        }
        found
    })
}

// 【補足】prepare() の結果。source は計算時点の AXValue 全文で、apply() 直前に再読込して
// 比較し、その間にテキストが変わっていたら選択を中止するために使う。location/length は UTF-16 単位。
struct Prepared {
    source: String,
    location: usize,
    length: usize,
}

// 【補足】選択範囲を計算する。手順:
//   1. 要素が AXSelectedTextRange の書き込みに対応しているか確認する。
//   2. AXValue（テキスト全文）を読み、リッチテキスト（markdown 表現と元テキストへのオフセット対応表）も取得する。
//   3. まず markdown 上で一意一致を探し、オフセット表で元テキストの位置に変換する。失敗したら素のテキストで探す。
//   4. selection が CursorBefore/CursorAfter なら長さ 0 の範囲（キャレット位置）に変換する。
unsafe fn prepare(element: AXUIElementRef, input: &SelectTextInput) -> anyhow::Result<Prepared> {
    anyhow::ensure!(
        is_attribute_settable(element, "AXSelectedTextRange"),
        "The element does not support setting AXSelectedTextRange"
    );
    let source = copy_string_attr(element, "AXValue")
        .ok_or_else(|| anyhow::anyhow!("The element has no readable text value"))?;
    let role = copy_string_attr(element, "AXRole").unwrap_or_default();
    let rich = crate::ax::app_text::read_rich_text(element, &role, Some(&source));
    let range = rich
        .as_ref()
        .and_then(|rich| {
            let (start, count) = unique_range(
                &rich.markdown,
                &input.text,
                input.prefix.as_deref(),
                input.suffix.as_deref(),
            )?;
            let start_offset = *rich.source_offsets.get(start)?;
            let end_offset = *rich.source_offsets.get(start + count)?;
            (end_offset > start_offset).then_some((start_offset, end_offset - start_offset))
        })
        .or_else(|| {
            unique_range(
                &source,
                &input.text,
                input.prefix.as_deref(),
                input.suffix.as_deref(),
            )
        });
    let (mut location, mut length) = range.ok_or_else(|| {
        anyhow::anyhow!("Text and adjacent context must identify exactly one match")
    })?;
    match input.selection {
        TextSelection::Text => {}
        TextSelection::CursorBefore => length = 0,
        TextSelection::CursorAfter => {
            location += length;
            length = 0;
        }
    }
    Ok(Prepared {
        source,
        location,
        length,
    })
}

// 【補足】テキスト入力欄にフォーカスを当てる。戻り値 true は「AX だけではフォーカスできないので
// ポインタークリック（click_field）が必要」を意味する。
//   - 入力欄以外のロール、既にフォーカス済み、AXFocused が書けない → false（何もしない）。
//   - Safari の Web 入力欄（AXDOMClassList を持つ）→ AX のフォーカス設定が効かないため true。
//   - それ以外は AXFocused=true を書き、反映されなければ true。
unsafe fn focus_field(element: AXUIElementRef, pid: i32) -> anyhow::Result<bool> {
    let role = copy_string_attr(element, "AXRole").unwrap_or_default();
    if !matches!(
        role.as_str(),
        "AXTextArea" | "AXTextField" | "AXDateTimeArea"
    ) || copy_bool_attr(element, "AXFocused") == Some(true)
    {
        return Ok(false);
    }
    if !is_attribute_settable(element, "AXFocused") {
        return Ok(false);
    }
    let class_list = CFString::new("AXDOMClassList");
    let mut classes = std::ptr::null();
    let status =
        AXUIElementCopyAttributeValue(element, class_list.as_concrete_TypeRef(), &mut classes);
    let classes = (!classes.is_null()).then(|| CFType::wrap_under_create_rule(classes));
    if crate::apps::bundle_id_for_pid(pid).as_deref() == Some("com.apple.Safari")
        && status == kAXErrorSuccess
        && classes.is_some()
    {
        return Ok(true);
    }
    let status = set_bool_attr_true(element, "AXFocused");
    anyhow::ensure!(
        status == kAXErrorSuccess,
        "AXFocused failed with AX error {status}"
    );
    Ok(copy_bool_attr(element, "AXFocused") != Some(true))
}

// 【補足】要素中心をウィンドウ内座標に変換し、ウィンドウ範囲内であることを確認してから
// app_pointer 経由で左クリック 1 回を送る（バックグラウンドのウィンドウにも届く経路）。
unsafe fn click_field(element: AXUIElementRef, pid: i32, window_id: u32) -> anyhow::Result<()> {
    let point = element_screen_center(element)
        .ok_or_else(|| anyhow::anyhow!("Text field has no clickable bounds"))?;
    let frame = crate::windows::window_bounds_by_id(window_id)
        .ok_or_else(|| anyhow::anyhow!("Text window has no bounds"))?;
    let local = (point.0 - frame.x, point.1 - frame.y);
    anyhow::ensure!(
        [point.0, point.1, local.0, local.1]
            .iter()
            .all(|value| value.is_finite())
            && local.0 >= 0.0
            && local.1 >= 0.0
            && local.0 <= frame.width
            && local.1 <= frame.height,
        "Text field is outside its window"
    );
    crate::input::app_pointer::click_button(
        pid,
        window_id,
        point,
        local,
        1,
        &[],
        crate::input::mouse::DragButton::Left,
    )
}

// 【補足】AXSelectedTextRange を読み、(開始位置, 長さ) を返す。AX の値は AXValue でラップされた
// CFRange なので、型 ID と値の種類を確認してから取り出す。取得できなければ None。
pub(crate) unsafe fn read_range(element: AXUIElementRef) -> Option<(usize, usize)> {
    let attr = CFString::new("AXSelectedTextRange");
    let mut value = std::ptr::null();
    let status = AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef(), &mut value);
    let value = (!value.is_null()).then(|| CFType::wrap_under_create_rule(value))?;
    if status != kAXErrorSuccess
        || CFGetTypeID(value.as_CFTypeRef()) != AXValueGetTypeID()
        || AXValueGetType(value.as_CFTypeRef() as AXValueRef) != kAXValueCFRangeType
    {
        return None;
    }
    let mut range = CFRange {
        location: 0,
        length: 0,
    };
    AXValueGetValue(
        value.as_CFTypeRef() as AXValueRef,
        kAXValueCFRangeType,
        (&mut range as *mut CFRange).cast(),
    )
    .then_some((
        usize::try_from(range.location).ok()?,
        usize::try_from(range.length).ok()?,
    ))
}

// 【補足】選択範囲を書き込む。テキストが prepare() 時点から変わっていれば中止し、書き込み後は
// 最大 200ms まで 10ms 間隔で読み戻して一致を確認する。戻り値 true = 確認済み、false = 送ったが未確認。
unsafe fn apply(element: AXUIElementRef, prepared: &Prepared) -> anyhow::Result<bool> {
    anyhow::ensure!(
        copy_string_attr(element, "AXValue").as_deref() == Some(prepared.source.as_str()),
        "Text changed before selection; observe again"
    );
    let range = CFRange {
        location: prepared.location.try_into()?,
        length: prepared.length.try_into()?,
    };
    let value = AXValueCreate(kAXValueCFRangeType, (&range as *const CFRange).cast());
    anyhow::ensure!(!value.is_null(), "Could not construct selection range");
    let value = CFType::wrap_under_create_rule(value.cast());
    let attr = CFString::new("AXSelectedTextRange");
    let status =
        AXUIElementSetAttributeValue(element, attr.as_concrete_TypeRef(), value.as_CFTypeRef());
    anyhow::ensure!(
        status == kAXErrorSuccess,
        "AXSelectedTextRange failed with AX error {status}"
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(200);
    loop {
        if read_range(element) == Some((prepared.location, prepared.length)) {
            return Ok(true);
        }
        if std::time::Instant::now() >= deadline {
            return Ok(false);
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】一意一致の判定を検証する。"banana" 中の "ana" は位置 1 と 3 で重なって 2 回現れるので
    // None（あいまい）になること、prefix/suffix で 1 つに絞れること、文脈が隣接していなければ一致しないこと、
    // 大文字小文字を区別すること、空文字は不可であることを確認する。誤った箇所を選択しないための保証。
    #[test]
    fn unique_matching_counts_overlap_and_requires_adjacent_context() {
        assert_eq!(unique_range("banana", "ana", None, None), None);
        assert_eq!(unique_range("banana", "ana", Some("b"), None), Some((1, 3)));
        assert_eq!(
            unique_range(
                "left cat right cat end",
                "cat",
                Some("right "),
                Some(" end")
            ),
            Some((15, 3))
        );
        assert_eq!(
            unique_range("left cat end", "cat", Some("left"), None),
            None
        );
        assert_eq!(unique_range("hello", "HELLO", None, None), None);
        assert_eq!(unique_range("hello", "", None, None), None);
    }

    // 【補足】範囲が UTF-16 コード単位で返ること（絵文字 🙂 は 2 単位）と、Unicode の正規等価性
    // （"cafe" + 結合アクセント と "café" が一致する）を検証する。AX API は UTF-16 位置を要求するため、
    // Rust の文字列（UTF-8 バイト位置）で計算すると選択位置がずれる問題を防ぐ。
    #[test]
    fn foundation_matches_unicode_and_reports_utf16_ranges() {
        assert_eq!(
            unique_range("🙂中文 cafe\u{301}", "中文", None, None),
            Some((2, 2))
        );
        assert_eq!(
            unique_range("🙂中文 cafe\u{301}", "café", None, None),
            Some((5, 5))
        );
        assert_eq!(unique_range("a🙂b", "🙂", None, None), Some((1, 2)));
    }
}
