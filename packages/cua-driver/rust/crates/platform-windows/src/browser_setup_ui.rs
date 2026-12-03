//! Exact Windows UIA setup for Chromium existing-profile attachment.
//!
//! Windows の UI Automation で対象を厳密に特定し、
//! Chromium の既存プロファイルに接続するためのセットアップ。

// 【補足】このファイルの役割:
// 利用者が普段使っている Chrome/Edge（既存プロファイル）にエージェントが CDP で接続するには、
// ブラウザー側で「リモートデバッグを許可する」チェックボックスを ON にする必要がある。
// このファイルは UI Automation（UIA）を使って次を自動で行う:
//   1. 新しいタブを開き、アドレスバーに設定ページ URL（例: chrome://inspect/#remote-debugging）を入れて移動
//   2. 設定ページであることを URL・見出し・ページタイトルで厳密に確認
//   3. 「Allow remote debugging for this browser instance」チェックボックスを ON にする
//   4. 成功時は一時タブを閉じ、失敗時はチェックを元に戻してタブを閉じる（ロールバック）
// 呼び出し元: browser_platform.rs の WindowsBrowserPlatform（enable / retain_pending /
// commit_pending / abort_pending を順に呼ぶ）。Linux 版は platform-linux/src/browser_setup_ui.rs。
// 対象が曖昧（候補が複数など）な場合は推測で操作せず、必ず BrowserRefusal で拒否する設計。

use std::time::{Duration, Instant};
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
};

use cua_driver_core::browser::{
    BrowserRefusal, BrowserRefusalCode, BrowserSetupDescriptor,
    EXISTING_PROFILE_SETUP_READY_TIMEOUT,
};
use windows::core::{Interface, BSTR};
use windows::Win32::UI::Accessibility::{
    IUIAutomationElement, IUIAutomationInvokePattern, IUIAutomationTogglePattern,
    IUIAutomationValuePattern, ToggleState_Off, ToggleState_On, UIA_InvokePatternId,
    UIA_TogglePatternId, UIA_ValuePatternId,
};

use crate::uia::UiaNode;

fn refusal(code: BrowserRefusalCode, message: impl Into<String>) -> BrowserRefusal {
    BrowserRefusal::new(code, message)
}

// 【補足】ノードの name/value/automation_id/help_text のいずれかが expected と
// （前後空白を除き、大文字小文字を無視して）完全一致するか。部分一致は使わない。
fn field_equals(node: &UiaNode, expected: &str) -> bool {
    [
        node.name.as_deref(),
        node.value.as_deref(),
        node.automation_id.as_deref(),
        node.help_text.as_deref(),
    ]
    .into_iter()
    .flatten()
    .any(|value| value.trim().eq_ignore_ascii_case(expected))
}

// 【補足】walk_tree() が保持する COM 要素ポインター（element_ptr）を解放する。
// 各分岐で必ず呼ばないと COM 参照がリークする。
fn release_nodes(nodes: &[UiaNode]) {
    for node in nodes.iter().filter(|node| node.element_ptr != 0) {
        unsafe { drop(IUIAutomationElement::from_raw(node.element_ptr as *mut _)) };
    }
}

// 【補足】指定のコントロール種別・ラベル・操作（invoke/toggle/set_value など）を満たす要素を探す。
// 0 件 → Ok(None)、1 件 → Ok(Some(ptr))、複数 → 曖昧なので Err（誤操作防止）。
fn unique_actionable(
    nodes: &[UiaNode],
    control_type: &str,
    label: &str,
    action: &str,
) -> Result<Option<usize>, BrowserRefusal> {
    let matches = nodes
        .iter()
        .filter(|node| {
            node.control_type == control_type
                && field_equals(node, label)
                && node.actions.iter().any(|value| value == action)
        })
        .map(|node| node.element_ptr)
        .collect::<Vec<_>>();
    match matches.as_slice() {
        [] => Ok(None),
        [element] => Ok(Some(*element)),
        _ => Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            format!("multiple exact {control_type} controls matched {label:?}"),
        )),
    }
}

// 【補足】現在の画面が本当にリモートデバッグ設定ページかを 3 条件の AND で確認する。
// - アドレスバー（"Address and search bar"）の値が setup_url と一致
// - Document（ページ本体）のタイトルが期待値のいずれかと一致
// - 見出し（Header/Text）が期待値と一致
// 別ページで同名のチェックボックスを押してしまう事故を防ぐため。
fn setup_page_proven(nodes: &[UiaNode], descriptor: &BrowserSetupDescriptor) -> bool {
    let exact_url = nodes.iter().any(|node| {
        node.control_type == "Edit"
            && field_equals(node, "Address and search bar")
            && node
                .value
                .as_deref()
                .is_some_and(|value| value.trim().eq_ignore_ascii_case(descriptor.setup_url))
    });
    let exact_heading = nodes.iter().any(|node| {
        matches!(node.control_type.as_str(), "Header" | "Text")
            && field_equals(node, descriptor.page_heading)
    });
    let exact_page = nodes.iter().any(|node| {
        node.control_type == "Document"
            && descriptor
                .page_titles
                .iter()
                .any(|title| field_equals(node, title))
    });
    exact_url && exact_page && exact_heading
}

// 【補足】設定ページと確認できた場合のみ、対象チェックボックスを一意に特定して返す。
fn exact_setup_checkbox(
    nodes: &[UiaNode],
    descriptor: &BrowserSetupDescriptor,
) -> Result<Option<usize>, BrowserRefusal> {
    if !setup_page_proven(nodes, descriptor) {
        return Ok(None);
    }
    unique_actionable(nodes, "CheckBox", descriptor.checkbox_label, "toggle")
}

// 【補足】以下の invoke / set_value / checkbox_state / toggle は、UIA の各パターン
// （InvokePattern=押す、ValuePattern=値設定、TogglePattern=ON/OFF）を使う薄いラッパー。
// from_raw で借りた COM 要素は mem::forget で drop させない（所有権は nodes 側にあり、
// release_nodes() で解放されるため。ここで drop すると二重解放になる）。
unsafe fn invoke(element_ptr: usize) -> Result<(), BrowserRefusal> {
    let element = IUIAutomationElement::from_raw(element_ptr as *mut _);
    let result = element
        .GetCurrentPattern(UIA_InvokePatternId)
        .and_then(|pattern| pattern.cast::<IUIAutomationInvokePattern>())
        .and_then(|pattern| pattern.Invoke());
    std::mem::forget(element);
    result.map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            format!("the exact UIA Invoke action failed: {error}"),
        )
    })
}

unsafe fn set_value(element_ptr: usize, value: &str) -> Result<(), BrowserRefusal> {
    let element = IUIAutomationElement::from_raw(element_ptr as *mut _);
    let result = element
        .GetCurrentPattern(UIA_ValuePatternId)
        .and_then(|pattern| pattern.cast::<IUIAutomationValuePattern>())
        .and_then(|pattern| pattern.SetValue(&BSTR::from(value)));
    std::mem::forget(element);
    result.map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            format!("the exact UIA Value action failed: {error}"),
        )
    })
}

// 【補足】ウィンドウを最前面にする。戻り値は (成功したか, グローバル入力を注入したか)。
// Windows は他アプリの前面化を制限するため、必要に応じて補助的な入力注入を行う
// （input モジュールの force_foreground_assisted）。注入した事実は副作用として報告に残す。
fn force_setup_foreground(target: windows::Win32::Foundation::HWND) -> (bool, bool) {
    unsafe { crate::input::force_foreground_assisted(target) }
}

// 【補足】アドレスバーに入れた設定 URL を Enter で確定し、ページ移動させる。
// UIA の SetValue だけでは移動しないため、実キー入力（Enter）が必要になる。手順:
// 1. 元の前面ウィンドウ（prior）を記録
// 2. ブラウザーを前面化 → アドレスバーにフォーカス → フォーカス取得を確認 → Enter 送信
//    （即時実行クロージャ `(|| { ... })()` で囲み、途中の return でも後続の復元処理に進めるようにしている）
// 3. 成否にかかわらず、元の前面ウィンドウを復元する
// &mut bool 引数は「どんな副作用を起こしたか」を呼び出し元の SetupUiHandle に記録するための出力引数。
fn confirm_setup_navigation(
    hwnd: u64,
    element_ptr: usize,
    foregrounded_window: &mut bool,
    injected_global_input: &mut bool,
    focused_setup_address_field: &mut bool,
) -> Result<(), BrowserRefusal> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    let target = HWND(hwnd as *mut _);
    let prior = unsafe { GetForegroundWindow() };
    let navigation = (|| {
        let (fronted, injected) = force_setup_foreground(target);
        *injected_global_input |= injected;
        if !fronted {
            return Err(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "Windows refused the bounded foreground assist for the exact browser window",
            ));
        }
        *foregrounded_window = true;

        let element = unsafe { IUIAutomationElement::from_raw(element_ptr as *mut _) };
        let focused = unsafe {
            element
                .SetFocus()
                .and_then(|_| element.CurrentHasKeyboardFocus())
        };
        std::mem::forget(element);
        match focused {
            Ok(value) if value.as_bool() => *focused_setup_address_field = true,
            Ok(_) => {
                return Err(refusal(
                    BrowserRefusalCode::BrowserWrongTargetRefused,
                    "the exact address-and-search field did not acquire keyboard focus",
                ));
            }
            Err(error) => {
                return Err(refusal(
                    BrowserRefusalCode::BrowserWrongTargetRefused,
                    format!("could not focus the exact address-and-search field: {error}"),
                ));
            }
        }

        *injected_global_input = true;
        crate::input::keyboard::send_key_synthesized(hwnd, "enter", &[]).map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("could not confirm the bounded setup navigation: {error}"),
            )
        })
    })();

    let restored = if prior.0.is_null() || prior == target {
        true
    } else {
        let (restored, injected) = force_setup_foreground(prior);
        *injected_global_input |= injected;
        restored
    };
    if !restored {
        return Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the setup navigation completed, but Windows refused to restore the prior foreground window",
        ));
    }
    navigation
}

// 【補足】チェックボックスの状態。UIA の「不定（indeterminate）」状態はエラーとして扱うため含めない。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CheckboxState {
    Off,
    On,
}

unsafe fn checkbox_state(element_ptr: usize) -> Result<CheckboxState, BrowserRefusal> {
    let element = IUIAutomationElement::from_raw(element_ptr as *mut _);
    let result = element
        .GetCurrentPattern(UIA_TogglePatternId)
        .and_then(|pattern| pattern.cast::<IUIAutomationTogglePattern>())
        .and_then(|pattern| pattern.CurrentToggleState());
    std::mem::forget(element);
    match result {
        Ok(state) if state == ToggleState_Off => Ok(CheckboxState::Off),
        Ok(state) if state == ToggleState_On => Ok(CheckboxState::On),
        Ok(_) => Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the exact remote-debugging checkbox had an indeterminate state",
        )),
        Err(error) => Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            format!("could not read the exact remote-debugging checkbox: {error}"),
        )),
    }
}

unsafe fn toggle(element_ptr: usize) -> Result<(), BrowserRefusal> {
    let element = IUIAutomationElement::from_raw(element_ptr as *mut _);
    let result = element
        .GetCurrentPattern(UIA_TogglePatternId)
        .and_then(|pattern| pattern.cast::<IUIAutomationTogglePattern>())
        .and_then(|pattern| pattern.Toggle());
    std::mem::forget(element);
    result.map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            format!("the exact UIA Toggle action failed: {error}"),
        )
    })
}

// 【補足】進行中のセットアップが「何を変更したか」を記録するハンドル。
// 失敗時に abort() で元に戻す範囲を判断し、エラー詳細（setup_side_effects）として報告するために使う。
// - opened_setup_page: 一時タブを開いて設定ページへ移動した（後で Ctrl+W で閉じる必要がある）
// - enabled_remote_debugging: 自分がチェックボックスを ON にした（ロールバック対象）
// - focused_setup_address_field / foregrounded_window / injected_global_input: 利用者の画面に及ぼした副作用
// - enable_attempted: すでに一度 toggle を試みた（二重に押して OFF に戻さないためのフラグ）
pub struct SetupUiHandle {
    hwnd: u64,
    descriptor: &'static BrowserSetupDescriptor,
    pub opened_setup_page: bool,
    pub enabled_remote_debugging: bool,
    pub focused_setup_address_field: bool,
    pub foregrounded_window: bool,
    pub injected_global_input: bool,
    enable_attempted: bool,
}

impl SetupUiHandle {
    // 【補足】自分が ON にしたチェックボックスを OFF に戻す。戻せた（または戻す必要がない）なら true。
    // 現在 ON であることを確認してから toggle する（OFF のものを押して ON にしてしまわないため）。
    fn rollback_remote_debugging(&mut self) -> bool {
        if !self.enabled_remote_debugging {
            return true;
        }
        let tree = crate::uia::walk_tree(self.hwnd, None);
        let checkbox = exact_setup_checkbox(&tree.nodes, self.descriptor);
        let restored = match checkbox {
            Ok(Some(element)) => unsafe {
                matches!(checkbox_state(element), Ok(CheckboxState::On)) && toggle(element).is_ok()
            },
            _ => false,
        };
        release_nodes(&tree.nodes);
        if restored {
            self.enabled_remote_debugging = false;
        }
        restored
    }

    // 【補足】失敗時の後始末。チェックを戻し、一時タブを閉じ、元のエラーに
    // 「どの副作用が起き、どれを戻せたか」を JSON の detail として付けて返す。
    // `mut self`（所有権ごと受け取る）なので、abort 後このハンドルは使えない。
    pub fn abort(mut self, error: BrowserRefusal) -> BrowserRefusal {
        let enabled_remote_debugging = self.enabled_remote_debugging;
        let restored_remote_debugging = self.rollback_remote_debugging();
        let opened_setup_page = self.opened_setup_page;
        let focused_setup_address_field = self.focused_setup_address_field;
        let foregrounded_window = self.foregrounded_window;
        let injected_global_input = self.injected_global_input;
        let closed_setup_page = self.close().unwrap_or(false);
        let mut error = error;
        let cause = error.detail.take();
        error.with_detail(serde_json::json!({
            "setup_side_effects": {
                "opened_setup_page": opened_setup_page,
                "closed_setup_page": closed_setup_page,
                "focused_setup_address_field": focused_setup_address_field,
                "enabled_remote_debugging": enabled_remote_debugging,
                "foregrounded_window": foregrounded_window,
                "injected_global_input": injected_global_input,
                "restored_remote_debugging": restored_remote_debugging,
            },
            "cause": cause,
        }))
    }

    // 【補足】成功時の後始末。まだ設定ページが表示されていることを確認してから Ctrl+W で一時タブを閉じる
    // （別タブに切り替わっていたら、無関係なタブを閉じてしまうため確認が必須）。
    // 戻り値: タブを開いていなければ None、閉じたら Some(true)。確認失敗時は abort してエラー。
    pub fn close_for_success(mut self) -> Result<Option<bool>, BrowserRefusal> {
        if !self.opened_setup_page {
            return Ok(None);
        }
        let tree = crate::uia::walk_tree(self.hwnd, None);
        let proven = setup_page_proven(&tree.nodes, self.descriptor);
        release_nodes(&tree.nodes);
        if !proven {
            let error = refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the temporary setup page was no longer exact before cleanup",
            );
            return Err(self.abort(error));
        }
        if let Err(error) = crate::input::keyboard::send_key_synthesized(self.hwnd, "w", &["ctrl"])
        {
            let error = refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("could not close the exact temporary setup tab: {error}"),
            );
            return Err(self.abort(error));
        }
        self.opened_setup_page = false;
        Ok(Some(true))
    }

    // 【補足】ベストエフォートでタブを閉じる（abort から呼ばれる）。エラーは返さず成否だけ返す。
    pub fn close(self) -> Option<bool> {
        if !self.opened_setup_page {
            return None;
        }
        let tree = crate::uia::walk_tree(self.hwnd, None);
        let proven = setup_page_proven(&tree.nodes, self.descriptor);
        release_nodes(&tree.nodes);
        Some(
            proven
                && crate::input::keyboard::send_key_synthesized(self.hwnd, "w", &["ctrl"]).is_ok(),
        )
    }
}

// 【補足】ウィンドウハンドル（hwnd）→ 後始末待ちの SetupUiHandle のプロセス全体の表。
// セットアップ（enable）と CDP 接続の確認は別の呼び出しで行われるため、その間ハンドルを保持しておく。
// OnceLock は初回アクセス時に一度だけ初期化される静的変数（Java の遅延初期化シングルトンに相当）。
fn pending_setups() -> &'static Mutex<HashMap<u64, SetupUiHandle>> {
    static PENDING: OnceLock<Mutex<HashMap<u64, SetupUiHandle>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

// 【補足】enable() の結果ハンドルを、接続確認が終わるまで保持する。
// 同じウィンドウに別のセットアップが保留中なら、どちらの後始末か区別できなくなるので拒否する
// （ロックを先に drop してから abort するのは、abort 中の処理でロックを長く持たないため）。
pub fn retain_pending(hwnd: u64, handle: SetupUiHandle) -> Result<(), BrowserRefusal> {
    let mut pending = pending_setups().lock().unwrap();
    if pending.contains_key(&hwnd) {
        drop(pending);
        return Err(handle.abort(refusal(
            BrowserRefusalCode::BrowserBindingAmbiguous,
            "another approved browser setup is already pending for this exact window",
        )));
    }
    pending.insert(hwnd, handle);
    Ok(())
}

// 【補足】接続に成功したときに呼ばれる。保留中ハンドルを取り出し、一時タブを閉じる。
// チェックボックスは ON のまま残す（接続を維持するため）。戻り値は一時タブを閉じたかどうか。
pub fn commit_pending(hwnd: u64) -> Result<bool, BrowserRefusal> {
    let handle = pending_setups()
        .lock()
        .unwrap()
        .remove(&hwnd)
        .ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserBindingStale,
                "the exact pending browser setup cleanup handle is missing",
            )
        })?;
    Ok(handle.close_for_success()?.unwrap_or(false))
}

// 【補足】接続に失敗したときに呼ばれる。保留中ハンドルがあればロールバックし、
// 無ければ「後始末できなかった」旨を detail に付けて元のエラーを返す。
pub fn abort_pending(hwnd: u64, error: BrowserRefusal) -> BrowserRefusal {
    match pending_setups().lock().unwrap().remove(&hwnd) {
        Some(handle) => handle.abort(error),
        None => error.with_detail(serde_json::json!({
            "setup_cleanup": "the exact pending browser setup cleanup handle was missing"
        })),
    }
}

// 【補足】リモートデバッグ設定を有効化するメイン処理（同期・ブロッキング。
// browser_platform.rs からは spawn_blocking 経由で別スレッドで呼ばれる）。手順:
// 1. 現在のタブがすでに設定ページなら、そのまま使う（タブは開かない）
// 2. そうでなければ:
//    a. 現在のタブ数を数え、「New Tab」ボタンを押す
//    b. タブ数がちょうど +1 になるまで最大 3 秒待つ
//    c. アドレスバーに setup_url を SetValue し、値が保持されたことを再取得して確認
//    d. confirm_setup_navigation() で Enter を押してページ移動
// 3. 最大 EXISTING_PROFILE_SETUP_READY_TIMEOUT（12 秒）ポーリングし、チェックボックスを確認:
//    - ON → 完了（自分で押した後なら enabled_remote_debugging=true を記録）
//    - OFF かつ未操作 → toggle して次の周回で ON になったかを確認
//    - OFF かつ操作済み → 反映待ち
// どの段階で失敗しても handle.abort() で副作用を戻してからエラーを返す。
pub fn enable(
    hwnd: u64,
    descriptor: &'static BrowserSetupDescriptor,
) -> Result<SetupUiHandle, BrowserRefusal> {
    let initial = crate::uia::walk_tree(hwnd, None);
    let initial_checkbox = exact_setup_checkbox(&initial.nodes, descriptor);
    let mut handle = match initial_checkbox {
        Ok(Some(_)) => SetupUiHandle {
            hwnd,
            descriptor,
            opened_setup_page: false,
            enabled_remote_debugging: false,
            focused_setup_address_field: false,
            foregrounded_window: false,
            injected_global_input: false,
            enable_attempted: false,
        },
        Ok(None) => {
            let tab_count_before = initial
                .nodes
                .iter()
                .filter(|node| node.control_type == "TabItem")
                .count();
            let new_tab = match unique_actionable(&initial.nodes, "Button", "New Tab", "invoke") {
                Ok(Some(element)) => element,
                Ok(None) => {
                    release_nodes(&initial.nodes);
                    return Err(refusal(
                        BrowserRefusalCode::BrowserWrongTargetRefused,
                        format!(
                            "the approved {} window has no exact New Tab button",
                            descriptor.product_name
                        ),
                    ));
                }
                Err(error) => {
                    release_nodes(&initial.nodes);
                    return Err(error);
                }
            };
            let invoked = unsafe { invoke(new_tab) };
            release_nodes(&initial.nodes);
            invoked?;

            let mut handle = SetupUiHandle {
                hwnd,
                descriptor,
                opened_setup_page: true,
                enabled_remote_debugging: false,
                focused_setup_address_field: false,
                foregrounded_window: false,
                injected_global_input: false,
                enable_attempted: false,
            };

            // 【補足】`loop { ... break 値; }` は値を返すループ（Rust の式指向構文）。
            // 新しいタブが 1 つ増えた時点の UIA ツリーを created として受け取る。
            let deadline = Instant::now() + Duration::from_secs(3);
            let mut created = loop {
                let tree = crate::uia::walk_tree(hwnd, None);
                let tab_count_after = tree
                    .nodes
                    .iter()
                    .filter(|node| node.control_type == "TabItem")
                    .count();
                if tab_count_after == tab_count_before + 1 {
                    break tree;
                }
                release_nodes(&tree.nodes);
                if Instant::now() >= deadline {
                    return Err(handle.abort(refusal(
                        BrowserRefusalCode::BrowserWrongTargetRefused,
                        format!(
                            "{} did not expose exactly one newly created tab",
                            descriptor.product_name
                        ),
                    )));
                }
                std::thread::sleep(Duration::from_millis(100));
            };
            let omnibox = unique_actionable(
                &created.nodes,
                "Edit",
                "Address and search bar",
                "set_value",
            )?
            .ok_or_else(|| {
                refusal(
                    BrowserRefusalCode::BrowserWrongTargetRefused,
                    format!(
                        "the approved {} window has no exact address-and-search field",
                        descriptor.product_name
                    ),
                )
            });
            let omnibox = match omnibox {
                Ok(element) => element,
                Err(error) => {
                    release_nodes(&created.nodes);
                    return Err(handle.abort(error));
                }
            };
            if let Err(error) = unsafe { set_value(omnibox, descriptor.setup_url) } {
                release_nodes(&created.nodes);
                return Err(handle.abort(error));
            }
            release_nodes(&created.nodes);
            // 【補足】SetValue 後にツリーを取り直し、アドレスバーが本当に setup_url を保持しているか確認する
            // （オートコンプリート等で値が変わっていないか）。Enter はこの新しい要素に対して送る。
            created = crate::uia::walk_tree(hwnd, None);
            let refreshed_omnibox = created
                .nodes
                .iter()
                .find(|node| {
                    node.control_type == "Edit"
                        && field_equals(node, "Address and search bar")
                        && node.value.as_deref().is_some_and(|value| {
                            value.trim().eq_ignore_ascii_case(descriptor.setup_url)
                        })
                })
                .map(|node| node.element_ptr);
            let Some(refreshed_omnibox) = refreshed_omnibox else {
                release_nodes(&created.nodes);
                return Err(handle.abort(refusal(
                    BrowserRefusalCode::BrowserWrongTargetRefused,
                    "the exact address field did not retain the setup URL",
                )));
            };
            if let Err(error) = confirm_setup_navigation(
                hwnd,
                refreshed_omnibox,
                &mut handle.foregrounded_window,
                &mut handle.injected_global_input,
                &mut handle.focused_setup_address_field,
            ) {
                release_nodes(&created.nodes);
                return Err(handle.abort(error));
            }
            release_nodes(&created.nodes);
            handle
        }
        Err(error) => {
            release_nodes(&initial.nodes);
            return Err(error);
        }
    };
    // 【補足】既存タブを使った分岐（1）では initial をまだ解放していないので、ここで解放する。
    if !handle.opened_setup_page {
        release_nodes(&initial.nodes);
    }

    let deadline = Instant::now() + EXISTING_PROFILE_SETUP_READY_TIMEOUT;
    loop {
        let tree = crate::uia::walk_tree(hwnd, None);
        let checkbox = exact_setup_checkbox(&tree.nodes, descriptor);
        match checkbox {
            Ok(Some(element)) => {
                let state = unsafe { checkbox_state(element) };
                let outcome = match state {
                    Ok(CheckboxState::On) => {
                        if handle.enable_attempted {
                            handle.enabled_remote_debugging = true;
                        }
                        Ok(true)
                    }
                    Ok(CheckboxState::Off) if !handle.enable_attempted => unsafe {
                        toggle(element).map(|_| false)
                    },
                    Ok(CheckboxState::Off) => Ok(false),
                    Err(error) => Err(error),
                };
                release_nodes(&tree.nodes);
                match outcome {
                    Ok(true) => return Ok(handle),
                    Ok(false) => handle.enable_attempted = true,
                    Err(error) => return Err(handle.abort(error)),
                }
            }
            Ok(None) => release_nodes(&tree.nodes),
            Err(error) => {
                release_nodes(&tree.nodes);
                return Err(handle.abort(error));
            }
        }
        if Instant::now() >= deadline {
            return Err(handle.abort(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!(
                    "the exact {} remote-debugging setup page did not become ready",
                    descriptor.product_name
                ),
            )));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cua_driver_core::browser::{existing_profile_setup_descriptor, BrowserProduct};

    // 【補足】Google Chrome 用の設定ページ記述子（URL・見出し・ラベル）をテストで使う。
    fn descriptor() -> &'static BrowserSetupDescriptor {
        existing_profile_setup_descriptor(BrowserProduct::GoogleChrome).unwrap()
    }

    fn node(control_type: &str, name: &str, value: Option<&str>, actions: &[&str]) -> UiaNode {
        UiaNode {
            element_index: (!actions.is_empty()).then_some(0),
            control_type: control_type.to_owned(),
            name: Some(name.to_owned()),
            value: value.map(str::to_owned),
            automation_id: None,
            help_text: None,
            actions: actions.iter().map(|value| (*value).to_owned()).collect(),
            runtime_id: None,
            enabled: None,
            selected: None,
            element_ptr: 7,
            center_x: 0,
            center_y: 0,
            rect: None,
            msaa_role: None,
            depth: 0,
            parent_element_index: None,
            in_web_content: false,
        }
    }

    // 【補足】URL・ページタイトル・見出しがすべて一致したときだけチェックボックス（ptr=7）が返り、
    // アドレスバーの URL が違う（別ページ）だけで None になることを検証する。
    // 同名チェックボックスが別ページにあっても操作しないことの保証。
    #[test]
    fn checkbox_requires_exact_url_heading_and_unique_toggle() {
        let nodes = vec![
            node(
                "Edit",
                "Address and search bar",
                Some(descriptor().setup_url),
                &["set_value"],
            ),
            node("Document", descriptor().page_titles[0], None, &[]),
            node("Header", descriptor().page_heading, None, &[]),
            node("CheckBox", descriptor().checkbox_label, None, &["toggle"]),
        ];
        assert_eq!(exact_setup_checkbox(&nodes, descriptor()).unwrap(), Some(7));

        let mut wrong_url = nodes.clone();
        wrong_url[0].value = Some("https://example.test/".to_owned()); // 【補足】URL だけ別物に差し替える
        assert_eq!(
            exact_setup_checkbox(&wrong_url, descriptor()).unwrap(),
            None
        );
    }
}
