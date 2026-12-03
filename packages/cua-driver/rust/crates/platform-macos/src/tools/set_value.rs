//! set_value tool — matches the Swift reference in SetValueTool.swift.
//!
//! Two modes, determined by the element's AXRole:
//!
//! * **AXPopUpButton**: Find the child option whose AXTitle or AXValue matches
//!   `value` (case-insensitive) and AXPress it. Open the menu first when its
//!   options are not exposed while closed. Safari's front-document fallback
//!   is used only when the exact requested window is already focused.
//!
//! * **Everything else**: Write `AXValue` directly (sliders, steppers, native
//!   text fields that expose a settable AXValue).
//!
//! set_value ツール。SetValueTool.swift の Swift 参照実装に合わせる。
//!
//! 要素の AXRole に応じて2つの方式を使い分ける。
//!
//! AXPopUpButton の場合は、AXTitle または AXValue が `value` に大文字・小文字を
//! 区別せず一致する子項目を探し、AXPress を実行する。閉じている間に項目を
//! 取得できない場合は先にメニューを開く。Safari の最前面文書を使う代替処理は、
//! 要求されたウィンドウがすでにフォーカスされている場合だけ使う。
//!
//! それ以外では `AXValue` を直接書き込む。スライダー、ステッパー、
//! 書き込み可能な AXValue を公開するネイティブのテキストフィールドなどが該当する。

// 【補足】このファイルの役割: macOS 向け CUA ドライバーの `set_value` ツール本体。
// エージェントが要素（element_index / element_token）を指定して「値をこれにして」と依頼したときに、
// キー入力を使わずアクセシビリティ API で直接値を設定する。処理の分岐は次のとおり。
//   1. Finder のファイル名 → AppleScript（Apple Events）による rename で、ディスク上の結果まで確認。
//   2. AXPopUpButton → select_popup_option()（必要ならメニューを開いて一致項目を AXPress）。
//      Safari の <select> は set_select_via_js()（osascript で JavaScript を実行）。
//   3. それ以外 → AXValue を数値→文字列の順で書き込み、読み戻して検証。拒否されたら
//      step_to_value() で AXIncrement/AXDecrement を繰り返して目標値に寄せる。
// Web コンテンツ上の要素は読み戻しが信用できないため、常に「未検証」として報告する。
// tools/mod.rs のツール登録処理で SetValueTool::new() として登録される。
use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;
use std::sync::Arc;

use crate::apps;
use crate::ax::bindings::{
    copy_bool_attr, copy_children, copy_number_attr, copy_string_attr, kAXErrorSuccess,
    perform_action, set_number_attr, set_string_attr, AXUIElementRef,
};
use crate::focus_guard;
use crate::window_change_detector::WindowChangeDetector;
use core_foundation::base::CFRelease;

use super::ToolState;

pub struct SetValueTool {
    state: Arc<ToolState>,
}

impl SetValueTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

// 【補足】LLM に見せるツール定義を一度だけ生成してキャッシュする。description で
// 「Web の自由入力には type_text_chars を使え」と案内し、AXValue が効かないケースへ誘導している。
static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "set_value".into(),
        description:
            "Set a value on a UI element. Two modes depending on element role:\n\
             \n\
             - **AXPopUpButton / select dropdown**: finds the child option whose \
             title or value matches `value` (case-insensitive) and AXPresses it. \
             Opens the menu first when the requested option is not exposed \
             while closed. Use this for HTML <select> elements in Safari or \
             any native NSPopUpButton.\n\
             \n\
             - **All other elements**: writes AXValue directly (sliders, steppers, \
             date pickers, native text fields that expose settable AXValue).\n\
             \n\
             For free-form text entry into web inputs, prefer `type_text_chars` \
             which synthesises key events — AXValue writes are ignored by WebKit."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            "required": ["pid", "value"],
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "pid": { "type": "integer" },
                "window_id": {
                    "type": "integer",
                    "description": "CGWindowID for the window whose get_window_state produced the element_index. Required when element_index is used; optional when element_token is supplied (the token carries it)."
                },
                "element_index": cua_driver_core::tool_schema::element_index_schema(),
                "element_token": cua_driver_core::tool_schema::element_token_schema(),
                "snapshot_id": cua_driver_core::tool_schema::snapshot_id_schema(),
                "value": {
                    "type": "string",
                    "description": "New value. AX will coerce to the element's native type."
                }
            },
            "additionalProperties": false
        }),
        read_only:   false,
        destructive: true,
        idempotent:  true,
        open_world:  true,
    })
}

#[async_trait]
impl Tool for SetValueTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        let pid = match args.require_i32("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let value = match args.require_str("value") {
            Ok(v) => v,
            Err(e) => return e,
        };

        // Surface 6: element_token / element_index precedence. Neither
        // is now schema-required so the resolver can centralize the
        // "missing addressing" error message.
        // Surface 6 における element_token と element_index の優先順位。どちらも
        // スキーマ上は必須にせず、対象指定が欠けた場合のエラーを解決処理で一元化する。
        let element_token_arg = args.opt_str("element_token");
        let window_id_arg = args.opt_u64("window_id").map(|v| v as u32);
        let element_index_arg = args.opt_u64("element_index").map(|v| v as usize);
        let resolved = match cua_driver_core::element_token::resolve_element_args(
            pid,
            element_index_arg,
            element_token_arg.as_deref(),
            args.opt_str("snapshot_id").as_deref(),
            window_id_arg,
            "set_value",
        ) {
            Ok(r) => r,
            Err(e) => return e,
        };
        let element_cache = crate::ax::cache::BoundElementCache::from_resolved(&resolved);
        let (element_index, window_id) = match resolved {
            cua_driver_core::element_token::ResolvedElement::None => {
                return ToolResult::error(
                    "set_value requires element_index (+ window_id) or element_token to \
                     address the target element.",
                )
            }
            cua_driver_core::element_token::ResolvedElement::Element {
                window_id: Some(wid),
                element_index: idx,
                via_token: _,
                ..
            } => (idx, wid),
            cua_driver_core::element_token::ResolvedElement::Element {
                window_id: None, ..
            } => {
                return ToolResult::error(
                    "set_value requires window_id when element_index is used \
                 (omit only when supplying element_token, which carries it).",
                )
            }
        };

        // Retain out of the cache so a concurrent get_window_state can't free
        // the element mid-action (use-after-free → daemon crash). Guard lives
        // to the end of this method, past the AX write below.
        // キャッシュから参照を取得して保持し、並行する get_window_state が
        // 進んでも操作中の要素が有効であるようにする。ガードは
        // 下の AX 書き込み後も、このメソッドが終了するまで保持する。
        let element_guard = match element_cache.get_element_retained(pid, window_id, element_index)
        {
            Some(e) => e,
            None => {
                return ToolResult::error(format!(
                    "Element index {element_index} not found. Call get_window_state first."
                ))
            }
        };
        let element_ptr = element_guard.as_ptr();

        // set_value is an always-background semantic AX mutation. Re-prove
        // that the retained element still belongs to the requested exact
        // window immediately before any cursor or AX work; a cache hit alone
        // is not delivery proof after a window lifecycle or Space change.
        // set_value は常にバックグラウンドで行う、AX による要素の値の変更。
        // カーソルや AX の操作を始める直前に、保持した要素が指定されたウィンドウに
        // 今も属することを確認し直す。ウィンドウの状態や操作スペースが変わったあと
        // では、キャッシュに要素があるだけでは正しい配送の根拠にならない。
        let _mutation_lease = match super::gate_background_window_action(
            pid,
            window_id,
            Some(element_ptr),
            cua_driver_core::background_input::BackgroundAction::AxSemantic,
        )
        .await
        {
            Ok(lease) => lease,
            Err(refusal_result) => return refusal_result,
        };

        // 【補足】ファイル名の変更を AXValue 書き込みで行うと、表示だけ変わって実ファイルが
        // 変わらない等の事故が起きうる。そのため:
        //   - Finder の「情報を見る」の名前欄（未フォーカス）→ 専用の名前変更 UI が必要として拒否。
        //   - 一覧表示中のファイル名（AXFilename あり、未フォーカス）→ Finder でパスが分かる場合だけ
        //     Apple Events の rename に切り替え、それ以外は拒否する。
        // rename には Some(パス) が入り、None なら通常の値設定に進む。
        let rename = unsafe {
            let element = element_ptr as AXUIElementRef;
            let filename = copy_string_attr(element, "AXFilename");
            let role = copy_string_attr(element, "AXRole");
            let finder = crate::apps::bundle_id_for_pid(pid).as_deref() == Some("com.apple.finder");
            if finder
                && role.as_deref() == Some("AXTextField")
                && copy_string_attr(element, "AXIdentifier").as_deref() == Some("Name")
                && copy_bool_attr(element, "AXFocused") != Some(true)
            {
                return ToolResult::computer_use_error(
                    "not_settable",
                    "Finder Get Info name requires the explicit rename UI",
                    false,
                );
            }
            if filename.is_some_and(|name| !name.is_empty())
                && copy_bool_attr(element, "AXFocused") != Some(true)
            {
                let path = crate::ax::app_text::element_url(element)
                    .as_deref()
                    .and_then(crate::apple_events::file_url_to_path);
                if !finder || path.is_none() {
                    return ToolResult::computer_use_error(
                        "not_settable",
                        "This listed file name requires the application's rename action",
                        false,
                    );
                }
                path
            } else {
                None
            }
        };
        if let Some(path) = rename {
            let renamed = tokio::task::spawn_blocking(move || {
                crate::apple_events::finder_rename(&path, &value)
            })
            .await;
            return match renamed {
                Ok(Ok(path)) => {
                    ToolResult::text(format!("Renamed and verified on disk: {}", path.display()))
                        .with_structured(serde_json::json!({
                            "path":"apple_events","verified":true,"effect":"confirmed",
                            "delivery_mode":"background"
                        }))
                }
                Ok(Err(error)) => ToolResult::computer_use_error(
                    error.code,
                    error.reason,
                    !matches!(error.code, "automation_denied" | "invalid_file_name"),
                ),
                Err(error) => {
                    ToolResult::computer_use_error("rename_unconfirmed", error.to_string(), true)
                }
            };
        }

        // 【補足】要素中心にエージェント用カーソルのオーバーレイを移動させる（表示上の演出で、
        // 実際のマウスカーソルは動かさない）。座標が取れなければ演出だけ省略する。
        let cursor_key = super::cursor_tools::resolve_cursor_key(&args);
        let center_ptr = element_ptr as usize;
        if let Ok(Some((screen_x, screen_y))) = tokio::task::spawn_blocking(move || unsafe {
            crate::ax::bindings::element_screen_center(center_ptr as AXUIElementRef)
        })
        .await
        {
            crate::cursor::overlay::send_command(
                cursor_key.clone(),
                cursor_overlay::OverlayCommand::PinAbove(window_id as u64),
            );
            crate::cursor::overlay::animate_cursor_to(cursor_key.clone(), screen_x, screen_y).await;
            self.state
                .cursor_registry
                .update_position(&cursor_key, screen_x, screen_y);
        }
        // An AXValue read-back is not ground truth for web content. Chromium,
        // WebKit, and Electron can echo the write through accessibility while
        // the renderer never observes it. Reuse type_text's bounded ancestor
        // check so native browser chrome stays trusted but rendered content is
        // always reported as unverified.
        // AXValue を読み戻すだけでは Web コンテンツでの変更を確認できない。Chromium、
        // WebKit、Electron はアクセシビリティ経由で書き込んだ値を返しても、レンダラーに
        // 変更が届かない場合がある。type_text と同じ上限付き祖先判定を使い、ブラウザーの
        // ネイティブ UI は信頼しつつ、レンダラーのコンテンツは常に未検証として報告する。
        let ax_echo_surface = super::type_text::target_in_web_area(
            pid,
            Some((element_ptr, Some(element_index))),
            Some(window_id),
        );

        // ── Focus-suppression wrap (Swift WindowChangeDetector + FocusGuard) ──
        // AXValue writes on popups / sliders can cause reflex activations
        // in Chromium-based apps; the AXPopUpButton path also AXPresses a
        // child option which can trigger app activation in some setups.
        // Swift の WindowChangeDetector と FocusGuard に対応する、フォーカス移動を抑える処理。
        // Chromium ベースのアプリでは、ポップアップやスライダーへの AXValue の書き込みが、
        // 自動的なアプリのアクティブ化を引き起こすことがある。AXPopUpButton 経路は子項目に
        // も AXPress を実行するので、環境によってはこちらもアクティブ化のきっかけになる。
        let prior_front = apps::frontmost_pid();
        let snapshot = WindowChangeDetector::snapshot(prior_front);

        let result = focus_guard::with_focus_suppressed(
            Some(pid),
            prior_front,
            "set_value.AXValue",
            || async move {
                tokio::task::spawn_blocking(move || {
                    set_value_blocking(element_ptr, element_index, pid, window_id, &value)
                })
                .await
            },
        )
        .await;

        let changes = snapshot.detect_async().await;

        // 【補足】結果の後処理:
        //   1. apply_surface_trust(): Web コンテンツなら verified=true を false に格下げする。
        //   2. apply_verification_label(): 未検証なら「✅ Set」を「📨 Sent (unverified)」に書き換える。
        //   3. ウィンドウ変化（新しいダイアログ等）の要約を文末に付け、structured を組み立てる。
        // Web コンテンツの場合は escalation でピクセル操作やブラウザーツールへの切り替えを推奨する。
        match result {
            Ok(Ok(mut outcome)) => {
                apply_surface_trust(&mut outcome, ax_echo_surface);
                apply_verification_label(&mut outcome);
                let mut msg = outcome.detail;
                msg.push_str(&changes.result_suffix());
                let verified = outcome.verified.unwrap_or(false);
                let mut structured = serde_json::json!({
                    "path": "ax",
                    "verified": verified,
                    "effect": if verified { "confirmed" } else { "unverifiable" },
                });
                if ax_echo_surface {
                    structured["escalation"] = serde_json::json!({
                        "recommended": "px",
                        "reason": "AXValue read-back is not trusted for web content. Verify \
                                   through the renderer; use browser page tools for a tab or \
                                   manipulate the control through its pixel action."
                    });
                }
                ToolResult::text(msg).with_structured(structured)
            }
            Ok(Err(error)) if error.is::<SafariFrontDocumentUnavailable>() => {
                safari_front_document_refusal(pid, window_id)
            }
            Ok(Err(e)) => ToolResult::error(format!("set_value failed: {e}")),
            Err(e) => ToolResult::error(format!("Task error: {e}")),
        }
    }
}

// ── Blocking implementation (runs on spawn_blocking thread) ─────────────────
// spawn_blocking スレッドで実行する同期処理。

/// Outcome of a `set_value` write.
///
/// `verified` is `None` for paths that do not perform a value read-back (the
/// AXPopUpButton path drives menu items rather than writing AXValue), and
/// `Some(false)` when a read-back ran but could not confirm the write. A
/// successful `AXUIElementSetAttributeValue` return code is not by itself
/// evidence that the value landed: web content behind an AXWebArea accepts the
/// write and echoes it back through AXValue while the renderer never observes
/// it — the same trap `type_text` already documents.
///
/// `set_value` による値の書き込み結果。
///
/// `verified` は読み戻しを行わない場合に `None`。AXPopUpButton は AXValue を
/// 書く代わりにメニュー項目を操作するのでこれに該当する。読み戻しを試しても
/// 書き込みを確認できなければ `Some(false)`。`AXUIElementSetAttributeValue` の
/// 成功コードだけでは、実際に値が反映された証拠にならない。AXWebArea 配下の
/// コンテンツは書き込みを受け付けて AXValue から同じ値を返しても、レンダラーが
/// 変更を認識しないことがある。`type_text` でも同じ制約を説明している。
struct SetValueOutcome {
    detail: String,
    verified: Option<bool>,
    /// `Some(false)` when the element already held the requested value, so the
    /// write was a no-op. Lets callers distinguish "idempotent" from "applied".
    ///
    /// 要素がすでに指定の値だった場合は `Some(false)`。実質的に何も変更し
    /// なかった場合と、値を新しく適用した場合を呼び出し元で区別できる。
    changed: Option<bool>,
}

// 【補足】Safari の「最前面ドキュメント」が要求ウィンドウと一致しないことを表す専用エラー型。
// anyhow::Error に包んで返し、invoke() 側で `error.is::<...>()` で型判定して専用の拒否応答に変換する。
// （Java で独自例外クラスを作り instanceof で分岐するのに近い。）
#[derive(Debug)]
struct SafariFrontDocumentUnavailable;

impl std::fmt::Display for SafariFrontDocumentUnavailable {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Safari's front document is not the exact requested window")
    }
}

impl std::error::Error for SafariFrontDocumentUnavailable {}

// 【補足】AppleScript の "in front document" は Safari の最前面ドキュメントに対して実行されるため、
// 対象 pid が最前面アプリで、かつフォーカス中のウィンドウが要求 window_id のときだけ true にする。
// そうでないと別タブ/別ウィンドウのページで JavaScript を実行してしまう。
fn safari_front_document_matches(
    pid: i32,
    window_id: u32,
    frontmost_pid: Option<i32>,
    focused_window_id: Option<u32>,
) -> bool {
    frontmost_pid == Some(pid) && focused_window_id == Some(window_id)
}

fn safari_front_document_refusal(pid: i32, window_id: u32) -> ToolResult {
    let reason = format!(
        "Safari's front document could not be proven to be requested window {window_id}; \
         no JavaScript was executed"
    );
    ToolResult::error(format!("Background input refused: {reason}"))
        .with_structured(serde_json::json!({
            "code": "background_unavailable",
            "effect": "refused",
            "pid": pid,
            "window_id": window_id,
            "reason": reason,
            "escalation": {
                "recommended": "foreground",
                "reason": "Bring the exact Safari window to the foreground, take a fresh observation, then retry; or use browser page tools."
            }
        }))
}

// 【補足】Web コンテンツ（ax_echo_surface=true）では、読み戻し一致を根拠にした verified=true を取り消す。
fn apply_surface_trust(outcome: &mut SetValueOutcome, ax_echo_surface: bool) {
    if ax_echo_surface && outcome.verified == Some(true) {
        outcome.verified = Some(false);
        outcome.changed = None;
        outcome.detail.push_str(
            " AXValue read-back is not trusted for web content; verify the \
             renderer via screenshot or use the browser page tools.",
        );
    }
}

// 【補足】検証できていない結果に成功マーク（✅）を残さないよう、文言を「送信済み（未検証）」に置き換える。
fn apply_verification_label(outcome: &mut SetValueOutcome) {
    if outcome.verified != Some(true) {
        if let Some(rest) = outcome.detail.strip_prefix("✅ Set") {
            outcome.detail = format!("📨 Sent (unverified){rest}");
        }
    }
}

// 【補足】spawn_blocking 上で実行される値設定の本体。ロールが AXPopUpButton かどうかで分岐する。
// 非ポップアップの流れ:
//   1. AXSlider/AXStepper 以外で AXValue が書き込み不可なら即エラー。
//   2. 書き込み前の値を読み、数値として解釈できれば数値で、だめなら文字列で書き込む。
//   3. 成功したら読み戻して classify_write() で判定。テキスト欄なら document_edit で
//      「文書が編集済み」とアプリに認識させ（保存対象にする）、できなければ失敗扱い。
//   4. 書き込み自体が拒否され、数値目標なら step_to_value() で段階的に近づける。
fn set_value_blocking(
    element_ptr: usize,
    element_index: usize,
    pid: i32,
    window_id: u32,
    value: &str,
) -> anyhow::Result<SetValueOutcome> {
    let element = element_ptr as AXUIElementRef;

    let role = unsafe { copy_string_attr(element, "AXRole") }.unwrap_or_default();

    if role == "AXPopUpButton" {
        let element_title = unsafe { copy_string_attr(element, "AXTitle") }.unwrap_or_default();
        // Menu-item selection, not an AXValue write — no read-back to report.
        // AXValue への書き込みではなくメニュー項目を選択したので、読み戻しの結果は報告しない。
        select_popup_option(
            element,
            element_index,
            pid,
            window_id,
            value,
            &element_title,
        )
        .map(|detail| SetValueOutcome {
            detail,
            verified: None,
            changed: None,
        })
    } else {
        if !matches!(role.as_str(), "AXSlider" | "AXStepper")
            && !unsafe { crate::ax::bindings::is_attribute_settable(element, "AXValue") }
        {
            anyhow::bail!("not_settable: this control does not permit replacing AXValue");
        }
        // Default path: write AXValue directly. Numeric controls (AXSlider /
        // AXStepper) reject a CFString with -25201 and need a CFNumber; text
        // fields take a CFString. Try numeric first when the value parses as a
        // number, then fall back to a string write.
        // Numeric target carried through so we can step toward it if the
        // direct writes are rejected (SwiftUI AXSlider rejects every AXValue
        // write with -25200 yet exposes a readable AXValue + increment/decrement
        // actions).
        // 通常は AXValue に直接書き込む。AXSlider や AXStepper などの数値コントロール
        // では CFString を渡すと -25201 で拒否され、CFNumber が必要になる。一方、
        // テキストフィールドは CFString を受け付ける。入力を数値として解析できれば数値の
        // 書き込みを先に試し、失敗すれば文字列として試す。いずれも拒否された場合に目標値に
        // 向けて段階的に動かせるよう、数値の目標を引き継ぐ。SwiftUI の AXSlider は AXValue への
        // 書き込みをすべて -25200 で拒否するが、値の読み取りと増減アクションには対応する。
        let numeric_target = value.trim().parse::<f64>().ok();
        // Read the value before writing so an unchanged field can be reported as
        // idempotent rather than silently indistinguishable from a fresh write.
        // 書き込む前に元の値を取得し、最初から同じだった場合と、
        // 新しく書き込まれた場合を区別して報告できるようにする。
        let before = unsafe { copy_string_attr(element, "AXValue") };
        let err = match numeric_target {
            Some(n) => {
                let e = unsafe { set_number_attr(element, "AXValue", n) };
                if e == kAXErrorSuccess {
                    e
                } else {
                    unsafe { set_string_attr(element, "AXValue", value) }
                }
            }
            None => unsafe { set_string_attr(element, "AXValue", value) },
        };
        if err == kAXErrorSuccess {
            let after = unsafe { copy_string_attr(element, "AXValue") };
            let (verified, changed) = classify_write(
                before.as_deref(),
                after.as_deref(),
                value,
                numeric_target.is_some(),
            );
            if verified == Some(false) {
                anyhow::bail!("write_not_applied: replacing AXValue did not match value readback; observe before retrying");
            }
            if verified == Some(true)
                && changed == Some(true)
                && matches!(role.as_str(), "AXTextArea" | "AXTextField")
                && unsafe { crate::document_edit::ensure_marked_after_ax_write(pid, element, true) }
                    == crate::document_edit::DocumentEdited::NotMarked
            {
                anyhow::bail!("write_not_applied: text value changed but the document could not register it for saving; observe before retrying");
            }
            let suffix = match (verified, changed) {
                (Some(true), Some(false)) => " Value already matched; write was idempotent.",
                (Some(true), _) => "",
                (Some(false), _) => " Read-back did not confirm the value; verify via screenshot.",
                (None, _) => " Value is not readable through AX; could not confirm.",
            };
            Ok(SetValueOutcome {
                detail: format!("✅ Set AXValue on [{element_index}] {role}.{suffix}"),
                verified,
                changed,
            })
        } else if let Some(target) = numeric_target {
            // Both direct writes failed for a numeric target — fall back to
            // stepping the control via AXIncrement / AXDecrement actions.
            // 数値の目標に対する2通りの直接書き込みが失敗したため、
            // AXIncrement または AXDecrement でコントロールを段階的に動かす。
            if step_to_value(element, target) {
                let after = unsafe { copy_string_attr(element, "AXValue") };
                let (verified, changed) =
                    classify_write(before.as_deref(), after.as_deref(), value, true);
                Ok(SetValueOutcome {
                    detail: format!(
                        "✅ Set AXValue on [{element_index}] {role} via AXIncrement/AXDecrement stepping."
                    ),
                    verified,
                    changed,
                })
            } else {
                anyhow::bail!("AXUIElementSetAttributeValue(AXValue) failed with error {err}")
            }
        } else {
            anyhow::bail!("AXUIElementSetAttributeValue(AXValue) failed with error {err}")
        }
    }
}

/// Decide what a post-write AXValue read proves.
///
/// Returns `(verified, changed)`:
/// - `verified = None` when AXValue is not readable at all, so the write can be
///   neither confirmed nor denied.
/// - `verified = Some(true)` when the read-back equals the requested value.
///   Numeric controls are compared numerically so `"25"` matches a slider that
///   reports `"25.0"`.
/// - `changed = Some(false)` when the read-back equals what was there before,
///   i.e. the element's value did not move. Combined with `verified` this
///   separates "already had the requested value" (verified + unchanged) from
///   "the write did not take" (unverified + unchanged).
///
/// 書き込み後に読み取った AXValue から、何を確認できるか判定する。
///
/// `(verified, changed)` の組を返す。
/// AXValue を読み取れず、書き込みの成功も失敗も確かめられない場合は `verified = None`。
/// 読み戻した値が要求値と等しければ `verified = Some(true)`。数値コントロールは
/// 数値として比較するため、要求値 `"25"` はスライダーから返った `"25.0"` にも一致する。
/// 読み戻した値が書き込み前と等しく、要素の値が変わっていなければ `changed = Some(false)`。
/// `verified` と組み合わせ、「要求された値をすでに持っていた」（確認済み・
/// 変化なし）と「書き込みが反映されなかった」（未確認・変化なし）を区別する。
fn classify_write(
    before: Option<&str>,
    after: Option<&str>,
    requested: &str,
    numeric: bool,
) -> (Option<bool>, Option<bool>) {
    let Some(after) = after else {
        return (None, None);
    };
    let matches = |observed: &str, expected: &str| -> bool {
        if observed == expected {
            return true;
        }
        if !numeric {
            return false;
        }
        match (
            observed.trim().parse::<f64>(),
            expected.trim().parse::<f64>(),
        ) {
            (Ok(a), Ok(b)) => {
                let scale = a.abs().max(b.abs()).max(1.0);
                (a - b).abs() <= 1e-9 * scale
            }
            _ => false,
        }
    };
    let verified = matches(after, requested);
    let changed = before.map(|before| !matches(after, before));
    (Some(verified), changed)
}

// ── AXIncrement / AXDecrement stepping fallback ──────────────────────────────
// AXIncrement／AXDecrement による段階的な代替処理。

/// Step a numeric control toward `target` using its `AXIncrement` /
/// `AXDecrement` actions. Used only when direct `AXValue` writes are rejected
/// (notably SwiftUI's `AXSlider`, which exposes a readable-but-unsettable
/// `AXValue` plus increment/decrement actions).
///
/// Returns `true` once the control's value lands within half of the last
/// observed step of `target`, `false` if it can't be read or can't be moved.
///
/// 数値コントロールを `AXIncrement` または `AXDecrement` で `target` に近付ける。
/// `AXValue` の直接書き込みが拒否された場合だけ使う。たとえば SwiftUI の
/// `AXSlider` は `AXValue` を読み取れても設定できず、値を増減するアクションを公開する。
///
/// 現在値が `target` から直近に観測したステップ幅の半分以内に
/// 入ったら `true` を返す。読み取りや移動ができない場合は `false` を返す。
fn step_to_value(element: AXUIElementRef, target: f64) -> bool {
    // Can't target precisely without feedback — bail if AXValue is unreadable.
    // 読み戻しがなければ目標値に正確に合わせられないので、
    // AXValue を読めない場合はここで終了する。
    let mut current = match unsafe { copy_number_attr(element, "AXValue") } {
        Some(v) => v,
        None => return false,
    };

    // Half of the last observed step. Start near-zero so we never declare the
    // target "reached" before performing (and observing) a real
    // AXIncrement/AXDecrement — otherwise a slider at 0.0 targeting 0.5 would
    // report success without ever moving. The radius widens only after we learn
    // the control's actual step size from an observed value change.
    // 直近に観測したステップ幅の半分を許容誤差にする。実際に AXIncrement か
    // AXDecrement で動かして確認する前に「到達」と誤認しないよう、初期値を
    // ほぼ 0 にする。たとえば現在値 0.0 から 0.5 を目指す際に1回も動かずに成功する
    // ことを防ぐ。実際の変化からステップ幅が判明したあとで許容範囲を広げる。
    let mut step_radius = f64::EPSILON;

    // Hard cap to prevent runaway on a control that never quite converges.
    // いつまでも目標に収束しないコントロールに対して
    // 繰り返し続けないよう、回数に上限を設ける。
    for _ in 0..500 {
        if (current - target).abs() <= step_radius {
            return true;
        }

        let action = if current < target {
            "AXIncrement"
        } else {
            "AXDecrement"
        };
        let _ = unsafe { perform_action(element, action) };

        let next = match unsafe { copy_number_attr(element, "AXValue") } {
            Some(v) => v,
            None => return false,
        };

        // The action didn't move the value — the control can't be stepped (or
        // has hit a min/max bound short of target). Stop to avoid looping.
        // アクションを実行しても値が動かない。段階的な変更に対応しないか、
        // 目標値に届く前に最小値／最大値に達しているので、ループを打ち切る。
        if next == current {
            return false;
        }

        // Refine the stop threshold to half of the actual step the control took.
        // 直近の操作が実際に値を動かした幅の半分を、停止のしきい値にする。
        let step = (next - current).abs();
        if step > 0.0 {
            step_radius = step / 2.0;
        }
        current = next;
    }

    // Exhausted the iteration cap without converging.
    // 目標値に収束する前に繰り返し回数の上限に達した。
    (current - target).abs() <= step_radius
}

// ── AXPopUpButton path ───────────────────────────────────────────────────────
// AXPopUpButton の処理。

// Popup selection ported from upstream 0.35.4.
// 上流のバージョン 0.35.4 から移植したポップアップ選択処理。
/// How long to wait for a popup's menu to publish its items after AXPress.
///
/// AXPress のあと、ポップアップメニューが項目を公開するのを待つ時間。
const POPUP_OPEN_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(2500);
/// Consecutive unchanged polls that mean the menu has finished filling in.
///
/// メニューの読み込みが終わったと判断するために、
/// 一覧が変化しないことを連続で確認する回数。
const POPUP_STABLE_POLLS: u32 = 3;
/// How long a dismissed menu may take to close before Escape is sent.
///
/// 閉じるように指示したメニューに Escape を送る前に、自然に閉じるのを待つ時間。
const POPUP_CLOSE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(300);
const POPUP_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(50);
/// AX messaging timeout while opening the menu. The target app enters its
/// menu-tracking loop inside the AXPress, so the call would otherwise block
/// for the full default timeout (~1.5 s) with the menu already open.
///
/// メニューを開く際の AX メッセージのタイムアウト。AXPress の中で
/// 対象アプリがメニューの追跡ループに入るので、これを設定しないとメニューが
/// 開いているのに既定のタイムアウト（約1.5秒）まで呼び出しが待たされる。
const POPUP_PRESS_TIMEOUT_SECONDS: f32 = 0.5;

/// One selectable entry of a popup: the retained AX element plus the title
/// and value it reports.
///
/// ポップアップの選択可能な1項目。保持した AX 要素と、その要素が返すタイトル・値を含む。
struct PopupOption {
    element: AXUIElementRef,
    title: String,
    value: String,
}

/// Release every retained option.
///
/// 保持していた全選択肢の参照を解放する。
fn release_options(options: &[PopupOption]) {
    for option in options {
        unsafe { CFRelease(option.element as _) };
    }
}

/// The popup's options as AX exposes them: its direct children, or, when a
/// child is an `AXMenu` (AppKit `NSPopUpButton`, Chromium `<select>`), that
/// menu's `AXMenuItem` children. Menus without items yield nothing, so an
/// unopened popup reads as empty instead of as one untitled option.
///
/// AX が公開するポップアップの選択肢を取得する。直接の子が選択肢である場合と、
/// 子が `AXMenu` でその下の `AXMenuItem` が選択肢である場合（AppKit の
/// `NSPopUpButton` や Chromium の `<select>`）がある。項目がないメニューは何も
/// 返さないので、閉じたポップアップが無名の選択肢1件でなく空として読まれる。
fn popup_options(popup: AXUIElementRef) -> Vec<PopupOption> {
    let mut options = Vec::new();
    for child in unsafe { copy_children(popup) } {
        let role = unsafe { copy_string_attr(child, "AXRole") }.unwrap_or_default();
        if role == "AXMenu" {
            for item in unsafe { copy_children(child) } {
                options.push(describe_option(item));
            }
            unsafe { CFRelease(child as _) };
        } else {
            options.push(describe_option(child));
        }
    }
    options.retain(|option| {
        let keep = !(option.title.is_empty() && option.value.is_empty());
        if !keep {
            unsafe {
                CFRelease(option.element as _);
            }
        }
        keep
    });
    options
}

fn describe_option(element: AXUIElementRef) -> PopupOption {
    PopupOption {
        element,
        title: unsafe { copy_string_attr(element, "AXTitle") }.unwrap_or_default(),
        value: unsafe { copy_string_attr(element, "AXValue") }.unwrap_or_default(),
    }
}

/// Index of the option whose title or value equals `value`, ignoring case and
/// surrounding whitespace.
///
/// タイトルまたは値が `value` に一致する選択肢の
/// インデックス。前後の空白と大文字・小文字は区別しない。
fn matching_option(options: &[(String, String)], value: &str) -> Option<usize> {
    let wanted = value.trim().to_lowercase();
    let mut matches = options
        .iter()
        .enumerate()
        .filter(|(_, (title, option_value))| {
            title.trim().to_lowercase() == wanted || option_value.trim().to_lowercase() == wanted
        });
    let index = matches.next()?.0;
    matches.next().is_none().then_some(index)
}

fn option_pairs(options: &[PopupOption]) -> Vec<(String, String)> {
    options
        .iter()
        .map(|option| (option.title.clone(), option.value.clone()))
        .collect()
}

fn describe_available(options: &[PopupOption]) -> String {
    options
        .iter()
        .map(|option| {
            let label = if option.title.is_empty() {
                &option.value
            } else {
                &option.title
            };
            format!("\"{label}\"")
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Whether the popup's menu is open right now: an `AXMenu` child that already
/// lists items. A closed AppKit popup has an empty `AXMenu` (or none), and a
/// closed Chromium popup lists only its selected item directly.
///
/// ポップアップが現在開いているかどうかは、子の `AXMenu` に項目が並んで
/// いるかで判定する。閉じた AppKit のポップアップは `AXMenu` が空または
/// 存在せず、閉じた Chromium のポップアップは選択中の1項目だけを直接表示する。
fn popup_menu_is_open(popup: AXUIElementRef) -> bool {
    let mut open = false;
    for child in unsafe { copy_children(popup) } {
        if unsafe { copy_string_attr(child, "AXRole") }.as_deref() == Some("AXMenu") {
            let items = unsafe { copy_children(child) };
            open |= !items.is_empty();
            for item in items {
                unsafe { CFRelease(item as _) };
            }
        }
        unsafe { CFRelease(child as _) };
    }
    open
}

/// Close a menu this call opened, without choosing anything. `AXCancel` is
/// enough for AppKit; Chromium's menu ignores it, so fall back to Escape sent
/// to the app (the open menu is what receives it).
///
/// 今回の呼び出しで開いたメニューを、項目を選ばずに閉じる。
/// AppKit は `AXCancel` で閉じられる。Chromium のメニューはこれを無視する
/// ので、アプリに Escape を送って、開いているメニューに受け取らせる。
fn dismiss_popup_menu(popup: AXUIElementRef, pid: i32) {
    for child in unsafe { copy_children(popup) } {
        let role = unsafe { copy_string_attr(child, "AXRole") }.unwrap_or_default();
        if role == "AXMenu" {
            let _ = unsafe { perform_action(child, "AXCancel") };
        }
        unsafe { CFRelease(child as _) };
    }
    let deadline = std::time::Instant::now() + POPUP_CLOSE_TIMEOUT;
    while popup_menu_is_open(popup) {
        if std::time::Instant::now() >= deadline {
            let _ = crate::input::keyboard::press_key_no_auth(pid, "escape", &[]);
            std::thread::sleep(POPUP_CLOSE_TIMEOUT);
            return;
        }
        std::thread::sleep(POPUP_POLL_INTERVAL);
    }
}

// 【補足】ポップアップ（ドロップダウン）で value に一致する項目を選ぶ。手順:
//   1. 閉じた状態で見えている選択肢から一致を探す（見つかれば即 AXPress）。
//   2. 選択肢が空で Safari なら、最前面ドキュメントを確認したうえで JavaScript 経路へ。
//   3. それ以外は別スレッドで AXPress してメニューを開き、50ms 間隔で一覧を監視する。
//      一致が出たら、または一覧が 3 回連続で変化しなくなったら（読み込み完了）、または 2.5 秒経ったら抜ける。
//   4. 一致項目を AXPress。失敗・不一致なら自分で開いたメニューを閉じる。
//   5. メニューを開いたスレッドの終了を join で待ち、保持した AX 要素を解放する。
fn select_popup_option(
    element: AXUIElementRef,
    element_index: usize,
    pid: i32,
    window_id: u32,
    value: &str,
    element_title: &str,
) -> anyhow::Result<String> {
    let mut options = popup_options(element);
    let mut opened_menu = false;
    let mut press_thread = None;

    if matching_option(&option_pairs(&options), value).is_none() {
        // Safari/WebKit: no AX children while the popup is closed. Set the
        // <select> through the DOM instead of opening a menu.
        // Safari／WebKit では閉じたポップアップに AX の子要素がないため、
        // メニューを開かずに DOM 経由で select 要素の値を設定する。
        if options.is_empty() {
            let app_name = crate::apps::get_app_name_for_pid(pid).unwrap_or_default();
            if app_name == "Safari" {
                if !safari_front_document_matches(
                    pid,
                    window_id,
                    apps::frontmost_pid(),
                    crate::ax::bindings::focused_window_id_of_pid(pid),
                ) {
                    release_options(&options);
                    return Err(anyhow::Error::new(SafariFrontDocumentUnavailable));
                }
                release_options(&options);
                return set_select_via_js(element_index, element_title, value);
            }
        }
        // AppKit NSPopUpButton and Chromium <select> publish their items only
        // while the menu is open (a closed Chromium popup lists just the
        // selected one). Open it, wait for the full list, press the match,
        // and close the menu again whatever happens. The menu's tracking
        // steals key focus; in the background the key-focus guard armed by
        // the caller hands it straight back to the user's front window.
        //
        // The AXPress returns only once the app's menu tracking lets it (or
        // the messaging timeout fires), so run it on its own thread and read
        // the items as soon as they appear: the menu, and with it the key
        // focus it holds, stays open for the shortest time.
        // AppKit の NSPopUpButton と Chromium の select 要素は、メニューが開いている間だけ
        // 一覧を公開する（閉じた Chromium のポップアップは選択中の項目だけ）。メニューを
        // 開き、一覧が揃うのを待って一致した項目を押し、成否にかかわらず再び閉じる。
        // メニューの追跡中はキーフォーカスが移るため、バックグラウンドでは
        // 呼び出し元で設定したガードが利用者の最前面のウィンドウへすぐに戻す。
        //
        // AXPress はメニューの追跡ループが終わるか、メッセージの期限に達するまで
        // 戻らない。そのため専用のスレッドで実行し、項目が現れたらすぐ読み取る。
        // メニューを開いてキーフォーカスを占める時間を最短にするため。
        let already_open = popup_menu_is_open(element);
        let closed_titles = if already_open {
            Vec::new()
        } else {
            option_pairs(&options)
        };
        release_options(&options);
        opened_menu = true;
        // A menu left open by an earlier click is already showing its items;
        // pressing again would close it.
        // 以前のクリックで開いたままのメニューには、すでに
        // 項目が表示されている。もう一度押すと閉じてしまう。
        if !already_open {
            let popup_address = element as usize;
            press_thread = Some(std::thread::spawn(move || unsafe {
                let popup = popup_address as AXUIElementRef;
                crate::ax::bindings::AXUIElementSetMessagingTimeout(
                    popup,
                    POPUP_PRESS_TIMEOUT_SECONDS,
                );
                let _ = perform_action(popup, "AXPress");
                crate::ax::bindings::AXUIElementSetMessagingTimeout(popup, 0.0);
            }));
        }
        let deadline = std::time::Instant::now() + POPUP_OPEN_TIMEOUT;
        let mut last_seen: Vec<(String, String)> = Vec::new();
        let mut stable_polls = 0;
        loop {
            options = popup_options(element);
            let seen = option_pairs(&options);
            // 【補足】一致が見つかった時点で監視を打ち切る（options はこのループ外で使うので解放しない）。
            if matching_option(&seen, value).is_some() {
                break;
            }
            // The menu is open once the list differs from the closed one; it
            // is complete once the list stops changing.
            // 一覧が閉じた状態と異なれば、メニューは開いたと判断する。
            // その後、一覧の変化が止まれば項目がすべて揃ったと判断する。
            if !seen.is_empty() && seen != closed_titles {
                stable_polls = if seen == last_seen {
                    stable_polls + 1
                } else {
                    0
                };
                if stable_polls >= POPUP_STABLE_POLLS {
                    break;
                }
            }
            last_seen = seen;
            if std::time::Instant::now() >= deadline {
                break;
            }
            release_options(&options);
            std::thread::sleep(POPUP_POLL_INTERVAL);
        }
        if options.is_empty() {
            dismiss_popup_menu(element, pid);
            if let Some(press) = press_thread.take() {
                let _ = press.join();
            }
            anyhow::bail!(
                "AXPopUpButton [{element_index}] \"{element_title}\" exposed no options even \
                 after its menu was opened, so nothing was selected. Click the popup, then \
                 choose the option with press_key (down, return) or a pixel click on the item."
            )
        }
    }

    let result = match matching_option(&option_pairs(&options), value) {
        Some(i) => {
            let option = &options[i];
            let err = unsafe { perform_action(option.element, "AXPress") };
            if err == kAXErrorSuccess {
                let label = if option.title.is_empty() {
                    &option.value
                } else {
                    &option.title
                };
                Ok(format!(
                    "✅ Selected '{label}' in AXPopUpButton [{element_index}] \
                     \"{element_title}\" via AX menu item AXPress{}.",
                    if opened_menu {
                        " (the popup's menu was opened for the selection and closed again)"
                    } else {
                        ""
                    }
                ))
            } else {
                if opened_menu {
                    dismiss_popup_menu(element, pid);
                }
                Err(anyhow::anyhow!(
                    "AXPress on menu item failed with error {err}"
                ))
            }
        }
        None => {
            if opened_menu {
                dismiss_popup_menu(element, pid);
            }
            Err(anyhow::anyhow!(
                "No option matching '{value}' in AXPopUpButton [{element_index}] \
                 \"{element_title}\". Available: [{}]",
                describe_available(&options)
            ))
        }
    };
    // The opening AXPress returns once the menu is closed or its timeout
    // fires; wait for it so no AX call outlives this tool call.
    // メニューを開く AXPress は、メニューが閉じるかタイムアウトすると復帰する。
    // このツールの呼び出しが終わっても AX 呼び出しだけが残らないよう、復帰を待つ。
    if let Some(press) = press_thread {
        let _ = press.join();
    }
    release_options(&options);
    result
}

#[cfg(test)]
mod popup_option_tests {
    use super::matching_option;

    fn pairs(titles: &[&str]) -> Vec<(String, String)> {
        titles
            .iter()
            .map(|title| ((*title).to_owned(), String::new()))
            .collect()
    }

    // 【補足】popup_option_tests: matching_option() の一致規則を検証する。
    // 大文字小文字と前後空白を無視して一致すること、一致なしは None になることを確認する。
    #[test]
    fn matches_title_ignoring_case_and_whitespace() {
        let options = pairs(&["Open", "Duplicate", "Closed"]);
        assert_eq!(matching_option(&options, "duplicate"), Some(1));
        assert_eq!(matching_option(&options, "  Closed "), Some(2));
        assert_eq!(matching_option(&options, "Pending"), None);
    }

    // 【補足】大文字小文字を無視すると 2 件一致する場合は None（あいまいなので選ばない）ことを検証する。
    #[test]
    fn refuses_ambiguous_options() {
        assert_eq!(matching_option(&pairs(&["Same", "same"]), "Same"), None);
    }

    // 【補足】表示タイトルが違っても AXValue 側が一致すれば選べることを検証する。
    #[test]
    fn matches_value_when_title_differs() {
        let options = vec![("Duplicate of".to_owned(), "dup".to_owned())];
        assert_eq!(matching_option(&options, "DUP"), Some(0));
    }
}

// ── Safari JavaScript fallback ───────────────────────────────────────────────
// Safari 用の JavaScript 代替処理。

/// Set an HTML `<select>` value in Safari via `osascript do JavaScript`.
/// Searches all `<select>` elements for an `<option>` whose text or value matches
/// `value` (case-insensitive), then sets it and dispatches a `change` event.
///
/// Safari の HTML の `<select>` 要素を `osascript do JavaScript` 経由で設定する。
/// すべての `<select>` から、テキストまたは値が `value` に大文字・小文字を
/// 区別せず一致する `<option>` を探し、値を設定して `change` イベントを送る。
// 【補足】【注意】element_index は結果メッセージに使うだけで、実際にはページ内の全 <select> を先頭から走査し、
// 最初に一致した option を設定する。同じ選択肢を持つ <select> が複数あると、意図と別のものが変わりうる。
// JavaScript の戻り値は "SET:値" または "NOTFOUND:候補一覧" の文字列で、Rust 側で接頭辞を見て分岐する。
fn set_select_via_js(
    element_index: usize,
    element_title: &str,
    value: &str,
) -> anyhow::Result<String> {
    // Percent-encode the lowercased value using only unreserved URL characters
    // as the allowed set, matching the Swift reference's percent-encoding approach.
    // This makes the string safe to embed in both a JS single-quoted string
    // (via decodeURIComponent) and an AppleScript double-quoted string.
    // Swift 参照実装に合わせ、小文字にした値を URL の非予約文字だけを許容する方法で
    // パーセントエンコードする。これで、JS のシングルクォート文字列（decodeURIComponent で
    // 復号）と AppleScript のダブルクォート文字列に安全に埋め込める。
    let v_low = value.to_lowercase();
    let v_encoded = percent_encode_unreserved(&v_low);

    // JavaScript that matches the Swift reference verbatim.
    // Swift 参照実装と同一の JavaScript。
    let js = format!(
        "(function(){{\
         var v=decodeURIComponent('{v_encoded}');\
         var ss=document.querySelectorAll('select'),opts=[];\
         for(var i=0;i<ss.length;i++){{\
         for(var j=0;j<ss[i].options.length;j++){{\
         var t=ss[i].options[j].text.toLowerCase(),\
         u=ss[i].options[j].value.toLowerCase();\
         opts.push(t+'|'+u);\
         if(t===v||u===v){{\
         ss[i].value=ss[i].options[j].value;\
         ss[i].dispatchEvent(new Event('change',{{bubbles:true}}));\
         return 'SET:'+ss[i].value;}}}}\
         }}return 'NOTFOUND:'+opts.join(',');\
         }})()"
    );

    let apple_script =
        format!("tell application \"Safari\" to do JavaScript \"{js}\" in front document");

    // Spawn osascript with a 10-second deadline. A stuck Safari permission
    // prompt or unresponsive renderer can cause wait() to block indefinitely,
    // which would stall the MCP tool handler permanently.
    // osascript を10秒の制限時間で起動する。Safari の許可ダイアログが
    // 応答しない場合や、レンダラーが停止している場合には wait() が
    // 戻らず、MCP のツール処理が止まり続けるおそれがあるため。
    let mut child = std::process::Command::new("osascript")
        .arg("-e")
        .arg(&apple_script)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| anyhow::anyhow!("osascript launch failed: {e}"))?;

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    anyhow::bail!("osascript timed out after 10 seconds");
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(e) => anyhow::bail!("osascript wait error: {e}"),
        }
    }
    let out = child
        .wait_with_output()
        .map_err(|e| anyhow::anyhow!("osascript output error: {e}"))?;

    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();

    if let Some(dom_val) = raw.strip_prefix("SET:") {
        Ok(format!(
            "✅ Set select [{element_index}] '{element_title}' to '{value}' via \
             Safari JavaScript (DOM value: \"{dom_val}\")."
        ))
    } else if let Some(available) = raw.strip_prefix("NOTFOUND:") {
        anyhow::bail!(
            "No <option> matching '{value}' found in any <select>. \
             Available (text|value): {available}"
        )
    } else if raw.is_empty() && !out.status.success() {
        let err_text = String::from_utf8_lossy(&out.stderr);
        anyhow::bail!("osascript failed: {}", err_text.trim())
    } else {
        anyhow::bail!(
            "JavaScript returned unexpected output: {}",
            &raw[..raw.len().min(200)]
        )
    }
}

// ── Percent-encoding helper ──────────────────────────────────────────────────
// パーセントエンコードの補助処理。

/// Percent-encode a string, leaving only unreserved URL characters (`-._~` +
/// alphanumerics) unencoded.  Matches the Swift reference's approach.
///
/// 文字列をパーセントエンコードし、URL の非予約文字（`-._~` と
/// 英数字）だけをそのまま残す。Swift 参照実装と同じ方式。
fn percent_encode_unreserved(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || b == b'_' || b == b'~' {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(hex_digit(b >> 4));
            out.push(hex_digit(b & 0xF));
        }
    }
    out
}

// 【補足】0〜15 を 16 進数の 1 文字（大文字）に変換する。15 を超える入力は呼び出し側で起こらない。
fn hex_digit(n: u8) -> char {
    match n {
        0..=9 => (b'0' + n) as char,
        10..=15 => (b'A' + n - 10) as char,
        _ => '0',
    }
}

#[cfg(test)]
mod tests {
    use super::{
        apply_surface_trust, apply_verification_label, classify_write,
        safari_front_document_matches, SetValueOutcome,
    };

    // 【補足】tests: Safari 判定と書き込み結果の分類（classify_write）、Web コンテンツの信頼度調整を検証する。
    // 以下は、pid と window_id の両方が最前面/フォーカス中と一致する場合だけ JavaScript 実行を許すことの検証。
    #[test]
    fn safari_script_requires_the_exact_frontmost_window() {
        assert!(safari_front_document_matches(42, 7, Some(42), Some(7)));
        assert!(!safari_front_document_matches(42, 7, Some(9), Some(7)));
        assert!(!safari_front_document_matches(42, 7, Some(42), Some(8)));
        assert!(!safari_front_document_matches(42, 7, Some(42), None));
    }

    #[test]
    fn unreadable_value_reports_neither_verified_nor_changed() {
        // AXValue is not exposed: the write can be neither confirmed nor denied,
        // so the tool must not claim success on the return code alone.
        // AXValue が公開されていないと、書き込みが成功したか失敗した
        // か確認できない。戻りコードだけで成功を報告してはならない。
        assert_eq!(
            classify_write(Some("old"), None, "new", false),
            (None, None)
        );
    }

    // 【補足】読み戻し値が要求値と一致し、前の値から変わっていれば (確認済み, 変化あり) になる。
    #[test]
    fn matching_read_back_verifies_the_write() {
        assert_eq!(
            classify_write(Some("old"), Some("new"), "new", false),
            (Some(true), Some(true))
        );
    }

    #[test]
    fn echoed_but_wrong_value_fails_verification() {
        // Web content behind an AXWebArea accepts the write and echoes a value
        // the renderer never took. A success return code must not be reported
        // as a verified write.
        // AXWebArea 配下の Web コンテンツは書き込みを受け付け、
        // レンダラーには適用されていない値をそのまま読み戻せる場合がある。
        // 戻りコードが成功でも、検証済みの書き込みと報告してはならない。
        assert_eq!(
            classify_write(Some("old"), Some("old"), "new", false),
            (Some(false), Some(false))
        );
    }

    // 【補足】元から同じ値だった場合は (確認済み, 変化なし) ＝ 冪等な書き込みとして区別できることを検証する。
    #[test]
    fn idempotent_write_is_verified_but_unchanged() {
        assert_eq!(
            classify_write(Some("same"), Some("same"), "same", false),
            (Some(true), Some(false))
        );
    }

    #[test]
    fn numeric_controls_compare_numerically() {
        // AXSlider reports "25.0" for a requested "25".
        // スライダーが要求値「25」に対して「25.0」を返す場合。
        assert_eq!(
            classify_write(Some("10"), Some("25.000000001"), "25", true),
            (Some(true), Some(true))
        );
    }

    // 【補足】数値でないターゲット（テキスト欄）では "007" と "7" を数値として同一視しないことを検証する。
    #[test]
    fn numeric_text_is_not_normalised_on_a_text_target() {
        assert_eq!(
            classify_write(Some("old"), Some("7"), "007", false),
            (Some(false), Some(true))
        );
    }

    // 【補足】書き込み前の値が読めなくても、書き込み後の値で検証はでき、changed だけ不明（None）になる。
    #[test]
    fn missing_before_still_verifies_numeric_after() {
        assert_eq!(
            classify_write(None, Some("25.0"), "25", true),
            (Some(true), None)
        );
    }

    // 【補足】Web コンテンツでは読み戻しが一致しても verified=false・changed=None に格下げされ、
    // 注意文が付くことを検証する（レンダラーに届いていない値を成功と報告しないため）。
    #[test]
    fn web_content_ax_echo_is_never_reported_as_verified() {
        let mut outcome = SetValueOutcome {
            detail: "Set value.".to_owned(),
            verified: Some(true),
            changed: Some(true),
        };
        apply_surface_trust(&mut outcome, true);
        assert_eq!(outcome.verified, Some(false));
        assert_eq!(outcome.changed, None);
        assert!(outcome.detail.contains("not trusted for web content"));
    }

    // 【補足】ネイティブ UI では読み戻し結果をそのまま信頼し、何も書き換えないことを検証する。
    #[test]
    fn native_read_back_remains_trusted() {
        let mut outcome = SetValueOutcome {
            detail: "Set value.".to_owned(),
            verified: Some(true),
            changed: Some(true),
        };
        apply_surface_trust(&mut outcome, false);
        assert_eq!(outcome.verified, Some(true));
        assert_eq!(outcome.changed, Some(true));
        assert_eq!(outcome.detail, "Set value.");
    }

    // 【補足】未検証の結果では「✅ Set」が「📨 Sent (unverified)」に置き換わることを検証する。
    #[test]
    fn unverified_result_does_not_keep_a_success_checkmark() {
        let mut outcome = SetValueOutcome {
            detail: "✅ Set AXValue on [4] AXTextField.".to_owned(),
            verified: Some(false),
            changed: Some(false),
        };
        apply_verification_label(&mut outcome);
        assert_eq!(
            outcome.detail,
            "📨 Sent (unverified) AXValue on [4] AXTextField."
        );
    }
}
