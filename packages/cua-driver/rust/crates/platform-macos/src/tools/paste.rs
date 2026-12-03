use std::ffi::c_void;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, OnceLock,
};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail};
use async_trait::async_trait;
use core_foundation::base::{CFEqual, CFRelease, CFTypeRef, TCFType};
use core_foundation::runloop::{
    kCFRunLoopDefaultMode, CFRunLoopAddSource, CFRunLoopGetCurrent, CFRunLoopRemoveSource,
    CFRunLoopRunInMode, CFRunLoopSourceRef,
};
use core_foundation::string::{CFString, CFStringRef};
use cua_driver_contract::{tool_contract, PasteInput};
use cua_driver_core::{
    action_record::{
        ActionEffect, ActionEvidence, ActionExecutionRecord, ActionTransport, ActualDelivery,
        EvidenceKind, RequestedDelivery,
    },
    background_input::{
        decide_background_input, BackgroundAction, BackgroundInputDecision, ExactWindowTarget,
    },
    protocol::ToolResult,
    tool::{Tool, ToolDef},
    tool_args::parse_typed_projection,
};
use serde_json::{json, Value};

use super::{pasteboard, ToolState};
use crate::ax::bindings::*;

// 【補足】このファイルの役割: MCP ツール `paste` の macOS 実装。指定テキスト（text / Markdown / HTML）を
// 対象アプリのウィンドウへ「クリップボード経由の Cmd+V」で貼り付ける。全体の流れ:
//   1. pasteboard::queue で貼り付けを 1 件ずつに直列化し、pasteboard::convert で貼り付け用の表現に変換
//   2. gate_background_window_action（tools/mod.rs）で対象ウィンドウへのバックグラウンド入力が許されるか判定
//   3. 専用スレッドで run_paste: クリップボードに一時的に内容を置き → 対象プロセスへ Cmd+V を送り →
//      アプリが内容を読んだか・編集が起きたかを観測 → 元のクリップボードを復元
//   4. 観測結果（送信した/読まれた/編集通知があった/復元できた）を構造化結果と実行記録で返す
// 「貼り付けが本当に正しく挿入されたか」までは確認できないため、成功しても effect は unverifiable と報告する。
// クリップボード部分の詳細は tools/pasteboard.rs を参照。

pub struct PasteTool;

impl PasteTool {
    pub fn new(_state: Arc<ToolState>) -> Self {
        Self
    }
}

static DEF: OnceLock<ToolDef> = OnceLock::new();

// 【補足】ドロップ（スコープ終了）時にキャンセルフラグを立てるガード。invoke の Future が途中で破棄された場合
// （MCP クライアントの切断やタイムアウトなど）でも、spawn_blocking 側の run_paste がそれに気付いて中断できる。
// Release/Acquire は「フラグを立てる前の書き込みが、読んだ側から見えること」を保証するメモリ順序指定。
struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

fn check_cancelled(cancelled: &AtomicBool) -> anyhow::Result<()> {
    if cancelled.load(Ordering::Acquire) {
        bail!("paste was cancelled");
    }
    Ok(())
}

// 【補足】AXObserver（AX の通知監視オブジェクト）を使うための C 関数宣言（FFI）。
// Observer は不透明ポインタ、Callback は通知時に呼ばれる C 互換関数の型。
type Observer = *mut c_void;
type Callback = unsafe extern "C" fn(Observer, AXUIElementRef, CFStringRef, *mut c_void);

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXObserverCreate(pid: i32, callback: Callback, observer: *mut Observer) -> AXError;
    fn AXObserverAddNotification(
        observer: Observer,
        element: AXUIElementRef,
        notification: CFStringRef,
        context: *mut c_void,
    ) -> AXError;
    fn AXObserverGetRunLoopSource(observer: Observer) -> CFRunLoopSourceRef;
}

// 【補足】AX 通知（選択範囲の変更・値の変更）のコールバック。context には Signals へのポインタを登録してあり、
// Signals::observe_effect で「書き込み・読み取りの後の編集通知」だけを効果として記録する。
unsafe extern "C" fn effect_notification(
    _observer: Observer,
    _element: AXUIElementRef,
    _name: CFStringRef,
    context: *mut c_void,
) {
    if let Some(signals) = (context as *const pasteboard::Signals).as_ref() {
        signals.observe_effect();
    }
}

// 【補足】貼り付けで対象アプリの編集が起きたかを観測するための仕組み。2 つの方法を併用する:
//   - baseline: フォーカス中の要素の AXSelectedTextRange（カーソル位置）と AXNumberOfCharacters（文字数）の
//     貼り付け前の値。後で比べて変化していれば編集が起きたと判断（ポーリング）
//   - observer: アプリ全体の AXSelectedTextChanged / AXValueChanged 通知を購読（イベント）
// どちらも使えない場合（available() が false）は効果を観測できないものとして扱う。
// CF オブジェクト（CFTypeRef 等）は手動の参照カウント管理なので、Drop で必ず CFRelease する。
struct EffectProbe {
    element: Option<AXUIElementRef>,
    baseline: Vec<(CFString, CFTypeRef)>,
    observer: Observer,
    signals: Arc<pasteboard::Signals>,
}

impl EffectProbe {
    fn new(pid: i32, window_id: u32, signals: Arc<pasteboard::Signals>) -> Self {
        unsafe {
            let element = crate::ax::exact_target::focused_element_in_window(pid, window_id);
            let mut baseline = Vec::new();
            if let Some(element) = element {
                let _ = AXUIElementSetMessagingTimeout(element, 0.1);
                for name in ["AXSelectedTextRange", "AXNumberOfCharacters"] {
                    let name = CFString::new(name);
                    let mut value = std::ptr::null();
                    let status = AXUIElementCopyAttributeValue(
                        element,
                        name.as_concrete_TypeRef(),
                        &mut value,
                    );
                    if status == kAXErrorSuccess && !value.is_null() {
                        baseline.push((name, value));
                    } else if !value.is_null() {
                        CFRelease(value);
                    }
                }
            }
            let mut observer = std::ptr::null_mut();
            if AXObserverCreate(pid, effect_notification, &mut observer) == kAXErrorSuccess
                && !observer.is_null()
            {
                let app = AXUIElementCreateApplication(pid);
                let mut registered = false;
                if !app.is_null() {
                    let _ = AXUIElementSetMessagingTimeout(app, 0.1);
                    for name in ["AXSelectedTextChanged", "AXValueChanged"] {
                        registered |= AXObserverAddNotification(
                            observer,
                            app,
                            CFString::new(name).as_concrete_TypeRef(),
                            Arc::as_ptr(&signals) as *mut c_void,
                        ) == kAXErrorSuccess;
                    }
                    CFRelease(app.cast());
                }
                if registered {
                    CFRunLoopAddSource(
                        CFRunLoopGetCurrent(),
                        AXObserverGetRunLoopSource(observer),
                        kCFRunLoopDefaultMode,
                    );
                } else {
                    CFRelease(observer.cast());
                    observer = std::ptr::null_mut();
                }
            }
            Self {
                element,
                baseline,
                observer,
                signals,
            }
        }
    }

    fn available(&self) -> bool {
        !self.observer.is_null() || !self.baseline.is_empty()
    }

    fn changed(&self) -> bool {
        if self.signals.effect.load(Ordering::Acquire) {
            return true;
        }
        let Some(element) = self.element else {
            return false;
        };
        unsafe {
            for (name, before) in &self.baseline {
                let mut after = std::ptr::null();
                let status =
                    AXUIElementCopyAttributeValue(element, name.as_concrete_TypeRef(), &mut after);
                if !after.is_null() {
                    let changed = status == kAXErrorSuccess && CFEqual(*before, after) == 0;
                    CFRelease(after);
                    if changed {
                        return true;
                    }
                }
            }
        }
        false
    }
}

impl Drop for EffectProbe {
    fn drop(&mut self) {
        unsafe {
            if !self.observer.is_null() {
                CFRunLoopRemoveSource(
                    CFRunLoopGetCurrent(),
                    AXObserverGetRunLoopSource(self.observer),
                    kCFRunLoopDefaultMode,
                );
                CFRelease(self.observer.cast());
            }
            for (_, value) in &self.baseline {
                CFRelease(*value);
            }
            if let Some(element) = self.element {
                CFRelease(element.cast());
            }
        }
    }
}

// 【補足】現在スレッドの CFRunLoop を最大 25ms 回す。AXObserver の通知は RunLoop を回したときに配送されるため、
// 待機ループの中で定期的に呼ぶ必要がある。
fn pump() {
    let before = Instant::now();
    unsafe {
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.025, 0);
    }
    // An empty CFRunLoop can return immediately; do not busy-spin while waiting.
    // 空の CFRunLoop はすぐに戻ることがあるので、待機中にビジーループしないようにする。
    if let Some(remaining) = Duration::from_millis(25).checked_sub(before.elapsed()) {
        std::thread::sleep(remaining);
    }
}

// 【補足】Cmd+V 送信後の待機。2 段階で判定する:
//   1. 最大 2 秒、アプリがクリップボードの内容を読む（signals.consumed）のを待つ。読まれずに提供終了・タイムアウトならエラー
//   2. 読まれた後、観測手段があれば最大 2 秒編集の兆候を待つ（無ければ 100ms 待って Ok(false)）
//      観測手段があるのに兆候が無ければ「読まれたが編集は確認できない」としてエラーにし、状態確認を促す
// 各ループで、キャンセルされていないこと・クリップボードがまだ自分の内容であること（owns_clipboard）を確認する。
// 利用者が途中でコピーした場合は、その新しい内容を壊さないよう中止する。
// 戻り値: Ok(true)=編集の兆候あり / Ok(false)=観測手段なし。
fn wait_for_paste(
    transaction: &pasteboard::Transaction,
    probe: &EffectProbe,
    cancelled: &AtomicBool,
) -> anyhow::Result<bool> {
    let read_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        check_cancelled(cancelled)?;
        if !transaction.owns_clipboard() {
            bail!("clipboard changed during paste; new clipboard was preserved");
        }
        if probe.signals.consumed.load(Ordering::Acquire) {
            break;
        }
        if probe.signals.finished.load(Ordering::Acquire) {
            bail!("paste content provider ended without supplying data");
        }
        if Instant::now() >= read_deadline {
            bail!("timed out waiting for an application to read paste content");
        }
        pump();
    }
    let observable = probe.available();
    let deadline = Instant::now()
        + if observable {
            Duration::from_secs(2)
        } else {
            Duration::from_millis(100)
        };
    loop {
        check_cancelled(cancelled)?;
        if !transaction.owns_clipboard() {
            bail!("clipboard changed during paste; new clipboard was preserved");
        }
        if observable && probe.changed() {
            return Ok(true);
        }
        if Instant::now() >= deadline {
            if observable {
                bail!("paste content was read, but no editing signal arrived before timeout; inspect app state before another action");
            }
            return Ok(false);
        }
        pump();
    }
}

// 【補足】run_paste の結果まとめ。dispatched=Cmd+V を送った / consumed=内容が読まれた /
// effect_observed=編集の兆候あり / foreground=前面入力経路を使った / restoration=クリップボード復元結果 / error=失敗理由。
#[derive(Default)]
struct Outcome {
    dispatched: bool,
    consumed: bool,
    effect_observed: bool,
    foreground: bool,
    restoration: Option<pasteboard::Restoration>,
    error: Option<String>,
}

// 【補足】実行記録を作る。Cmd+V を送っていなければ Refused（拒否）、送っていれば Unverifiable（検証不能）。
// 「読まれた」「編集通知があった」は証拠（evidence）として追加するが、それをもって挿入成功とはみなさない
// （読んだのが別アプリかもしれず、挿入内容も確認していないため）。
fn action_record(outcome: &Outcome) -> ActionExecutionRecord {
    let (transport, requested, actual, detail) = if outcome.foreground {
        (
            ActionTransport::MacosCgEventHid,
            RequestedDelivery::Foreground,
            ActualDelivery::Foreground,
            "one exact-window foreground Command-V dispatch was attempted",
        )
    } else {
        (
            ActionTransport::MacosCgEventPid,
            RequestedDelivery::Background,
            ActualDelivery::Background,
            "one targeted Command-V dispatch was attempted",
        )
    };
    let mut record = ActionExecutionRecord::builder(
        if outcome.dispatched {
            ActionEffect::Unverifiable
        } else {
            ActionEffect::Refused
        },
        transport,
        requested,
    );
    if outcome.dispatched {
        record = record.actual_delivery(actual).evidence(ActionEvidence {
            kind: EvidenceKind::NativeApiResult,
            detail: detail.into(),
        });
    }
    if outcome.dispatched && outcome.consumed {
        record = record.evidence(ActionEvidence {
            kind: EvidenceKind::EventReceipt,
            detail: "a pasteboard reader requested content; its identity and document insertion are unverified".into(),
        });
    }
    if outcome.dispatched && outcome.effect_observed {
        record = record.evidence(ActionEvidence {
            kind: EvidenceKind::EventReceipt,
            detail: "an AX editing signal or focused selection/character-count delta followed paste; exact inserted content is unverified".into(),
        });
    }
    record.build().expect("paste execution record is valid")
}

// 【補足】ブロッキングスレッド上で実際の貼り付けを行う。手順:
//   1. Screen Sharing（画面共有アプリ）は修飾キーの転送の都合で対象外としてエラー
//   2. バックグラウンド経路ならキーボード入力の準備（prepare_background_keyboard）、EffectProbe で観測開始
//   3. pasteboard::Transaction::begin でクリップボードに内容を置く（元の内容は保存）
//   4. 送信直前にもう一度、対象ウィンドウへの入力可否（decide_background_input）とクリップボード所有を確認し、
//      対象プロセスに Cmd+V（"v" + super 修飾）を送る（foreground=true なら前面化して HID 経由で送る）
//   5. wait_for_paste で結果を待ち、成否にかかわらず transaction.restore() でクリップボードを戻す
//   6. 動作と復元の結果の組み合わせから最終的なエラーを決める（両方失敗なら両方の理由を連結）
// 内側の `(|| -> anyhow::Result<..> { ... })()` は即時実行クロージャで、`?` による早期リターンを
// この範囲に閉じ込めるための書き方（後片付けを必ず実行するため）。
fn run_paste(
    pid: i32,
    window_id: u32,
    content: pasteboard::Representations,
    foreground: bool,
    cancelled: &AtomicBool,
) -> Outcome {
    let mut outcome = Outcome {
        foreground,
        ..Outcome::default()
    };
    let signals = Arc::new(pasteboard::Signals::default());
    let result = (|| -> anyhow::Result<()> {
        check_cancelled(cancelled)?;
        if crate::input::keyboard::is_screen_sharing_pid(pid) {
            bail!("paste is unavailable for Screen Sharing modifier forwarding");
        }
        if !foreground {
            crate::input::skylight::prepare_background_keyboard(pid, window_id)?;
        }
        let probe = EffectProbe::new(pid, window_id, Arc::clone(&signals));
        check_cancelled(cancelled)?;
        let mut transaction = pasteboard::Transaction::begin(content, Arc::clone(&signals))?;
        let action = (|| -> anyhow::Result<bool> {
            check_cancelled(cancelled)?;
            if !transaction.owns_clipboard() {
                bail!("clipboard changed before paste dispatch; new clipboard was preserved");
            }
            if foreground {
                crate::input::skylight::with_foreground_hid_activation(pid, window_id, || {
                    check_cancelled(cancelled)?;
                    if !transaction.owns_clipboard() {
                        bail!(
                            "clipboard changed before paste dispatch; new clipboard was preserved"
                        );
                    }
                    outcome.dispatched = true;
                    crate::input::keyboard::press_key_global("v", &["super"])
                })?;
            } else {
                let facts = crate::ax::exact_target::gather_background_facts(pid, window_id, None);
                if !matches!(
                    decide_background_input(
                        ExactWindowTarget { pid, window_id },
                        &facts,
                        BackgroundAction::GenericKey
                    ),
                    BackgroundInputDecision::Execute { .. }
                ) {
                    bail!("paste target changed before dispatch; refresh app state");
                }
                crate::input::skylight::prepare_background_keyboard(pid, window_id)?;
                check_cancelled(cancelled)?;
                if !transaction.owns_clipboard() {
                    bail!("clipboard changed before paste dispatch; new clipboard was preserved");
                }
                outcome.dispatched = true;
                crate::input::keyboard::hotkey(pid, "v", &["super"])?;
            }
            wait_for_paste(&transaction, &probe, cancelled)
        })();
        let restored = transaction.restore();
        outcome.restoration = restored.as_ref().ok().copied();
        match (action, restored) {
            (Ok(effect), Ok(pasteboard::Restoration::Restored)) => {
                outcome.effect_observed = effect;
                Ok(())
            }
            (Ok(_), Ok(pasteboard::Restoration::ExternalChange)) => Err(anyhow!(
                "clipboard changed during paste; new clipboard was preserved"
            )),
            (Err(error), Ok(_)) => Err(error),
            (Ok(_), Err(error)) => Err(error),
            (Err(action), Err(cleanup)) => Err(anyhow!(
                "{action}; clipboard cleanup also failed: {cleanup}"
            )),
        }
    })();
    outcome.consumed = signals.consumed.load(Ordering::Acquire);
    outcome.error = result.err().map(|error| error.to_string());
    outcome
}

#[async_trait]
impl Tool for PasteTool {
    fn def(&self) -> &ToolDef {
        DEF.get_or_init(|| ToolDef::from_contract(&tool_contract("paste").expect("paste contract")))
    }

    // 【補足】ツール本体。pid と window_id を検証し、貼り付けキュー → 内容変換 → 入力可否の判定を行ってから
    // spawn_blocking で run_paste を実行する。ブロッキング側では:
    //   - キューのロックと排他リースをクロージャ内へ移動し、処理が終わるまで保持
    //   - 対象が最前面でなければ focus_steal::begin_suppression で「Cmd+V によるフォーカス奪取」を抑止
    //   - autoreleasepool で Objective-C の一時オブジェクトを確実に解放
    // 現状 foreground は常に false（バックグラウンド経路のみ）で、前面経路のコードは将来用に残っている【推測】。
    async fn invoke(&self, args: Value) -> ToolResult {
        let input = match parse_typed_projection::<PasteInput>("paste", &args) {
            Ok(input) => input,
            Err(error) => return error,
        };
        let (pid, window_id) = match (i32::try_from(input.pid), u32::try_from(input.window_id)) {
            (Ok(pid), Ok(window_id)) if pid > 0 && window_id > 0 => (pid, window_id),
            _ => {
                return ToolResult::error(
                    "paste requires a positive native pid and window_id within platform bounds",
                )
            }
        };
        let cancelled = Arc::new(AtomicBool::new(false));
        let _cancel = CancelOnDrop(Arc::clone(&cancelled));
        let queue = pasteboard::queue().lock_owned().await;
        let content = match pasteboard::convert(input.text, input.format).await {
            Ok(content) => content,
            Err(error) => return ToolResult::error(format!("paste: {error}")),
        };
        let foreground = false;
        let mutation = if foreground {
            super::acquire_background_mutation(pid).await
        } else {
            match super::gate_background_window_action(
                pid,
                window_id,
                None,
                BackgroundAction::GenericKey,
            )
            .await
            {
                Ok(lease) => lease,
                Err(error) => return error,
            }
        };
        let result = tokio::task::spawn_blocking(move || {
            let (_queue, _mutation) = (queue, mutation);
            let prior = crate::apps::frontmost_pid();
            let _focus = if foreground {
                None
            } else {
                prior.filter(|prior| *prior != pid).map(|prior| {
                    crate::focus_steal::begin_suppression(Some(pid), prior, "paste.CGEvent")
                })
            };
            objc2::rc::autoreleasepool(|_| {
                run_paste(pid, window_id, content, foreground, &cancelled)
            })
        })
        .await;
        let outcome = match result {
            Ok(outcome) => outcome,
            Err(error) => return ToolResult::error(format!("paste worker failed: {error}")),
        };
        let structured = json!({
            "path": if outcome.foreground { "clipboard_paste_foreground" } else { "clipboard_paste" },
            "dispatched": outcome.dispatched,
            "clipboard_consumed": outcome.consumed,
            "ax_effect_observed": outcome.effect_observed,
            "clipboard_restored": outcome.restoration == Some(pasteboard::Restoration::Restored),
            "external_clipboard_preserved": outcome.restoration == Some(pasteboard::Restoration::ExternalChange),
            "verified": false,
            "effect": if outcome.dispatched { "unverifiable" } else { "refused" },
        });
        let record = action_record(&outcome);
        let result = match outcome.error {
            Some(error) => ToolResult::error(format!("paste: {error}")).with_structured(structured),
            None => ToolResult::text(
                "Paste content was read; inspect the app to confirm the inserted content.",
            )
            .with_structured(structured),
        };
        result.with_action_record(record)
    }
}

#[cfg(test)]
mod tests {
    // 【補足】テスト: キャンセル伝播と、実行記録・効果判定が「読まれた」ことを過大評価しないことを検証する。
    use super::*;

    // 【補足】CancelOnDrop をドロップするとフラグが立ち、ワーカー側の check_cancelled がエラーになることを確認。
    #[test]
    fn cancellation_is_visible_to_the_cleanup_worker() {
        let flag = Arc::new(AtomicBool::new(false));
        let guard = CancelOnDrop(Arc::clone(&flag));
        assert!(check_cancelled(&flag).is_ok());
        drop(guard);
        assert!(check_cancelled(&flag).is_err());
    }

    // 【補足】内容が読まれても effect は Unverifiable のままで、未送信なら Refused・配送なし、
    // 前面経路なら transport が HID・配送が Foreground になることを確認。
    #[test]
    fn paste_receipt_never_equates_provider_read_with_document_insertion() {
        let outcome = Outcome {
            dispatched: true,
            consumed: true,
            ..Outcome::default()
        };
        let record = action_record(&outcome);
        assert_eq!(record.effect, ActionEffect::Unverifiable);
        assert_eq!(record.transport, ActionTransport::MacosCgEventPid);
        assert!(record.fallbacks.is_empty());
        assert!(record.validate().is_ok());
        let refused = action_record(&Outcome::default());
        assert_eq!(refused.effect, ActionEffect::Refused);
        assert_eq!(refused.actual_delivery, None);

        let foreground = action_record(&Outcome {
            dispatched: true,
            foreground: true,
            ..Outcome::default()
        });
        assert_eq!(foreground.transport, ActionTransport::MacosCgEventHid);
        assert_eq!(foreground.actual_delivery, Some(ActualDelivery::Foreground));
        assert!(foreground.validate().is_ok());
    }

    // 【補足】AX 通知コールバックは、読み取り（consumed）と書き込み（written）が揃う前は効果を立てず、
    // 揃った後にだけ立てることを確認（null ポインタを渡しているのは引数がこの関数で使われないため）。
    #[test]
    fn effect_callback_does_not_turn_consumption_into_effect() {
        let signals = pasteboard::Signals::default();
        let ptr = &signals as *const _ as *mut c_void;
        unsafe {
            effect_notification(
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
                ptr,
            );
        }
        assert!(!signals.effect.load(Ordering::Acquire));
        signals.consumed.store(true, Ordering::Release);
        signals.written.store(true, Ordering::Release);
        unsafe {
            effect_notification(
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
                ptr,
            );
        }
        assert!(signals.effect.load(Ordering::Acquire));
    }

    // 【補足】Cmd+V 送信前に別アプリがクリップボードを読んだだけの場合、証拠として扱わず Refused になることを確認。
    #[test]
    fn unrelated_clipboard_read_before_dispatch_does_not_claim_action_evidence() {
        let record = action_record(&Outcome {
            consumed: true,
            ..Outcome::default()
        });
        assert_eq!(record.effect, ActionEffect::Refused);
        assert_eq!(record.actual_delivery, None);
        assert!(record.evidence.is_empty());
        assert!(record.validate().is_ok());
    }
}
