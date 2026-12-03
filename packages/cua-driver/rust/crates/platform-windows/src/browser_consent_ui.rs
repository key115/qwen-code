//! Exact Windows UIA handling for Chromium's browser-owned debugging consent.
//!
//! Chromium 自身が管理するデバッグの同意画面を、Windows の UIA で正確に扱う。

// 【補足】このファイルの役割:
// Chrome/Edge などの既存プロファイルへリモートデバッグ（CDP）で再接続すると、ブラウザーが
// 「Allow remote debugging?（リモートデバッグを許可しますか?）」というダイアログを出す。
// このファイルは、そのダイアログを UI Automation（UIA: Windows のアクセシビリティ API）で探し、
// 本物のブラウザー UI 上にある「Allow」ボタンを 1 つだけ特定して押す。
// 呼び出し元: browser_platform.rs の WindowsBrowserPlatform::handle_existing_profile_consent()。
// 安全上の要点: Web ページ内に偽のダイアログ（なりすまし）が描かれていても押さないよう、
// Web コンテンツ（UIA の "Document" 配下）の要素は信頼対象から除外する。
// Linux 版は platform-linux/src/browser_consent_ui.rs にある。

use std::time::{Duration, Instant};

use cua_driver_core::browser::{
    BrowserConsentOutcome, BrowserConsentRequest, BrowserRefusal, BrowserRefusalCode,
};
use windows::core::Interface;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Accessibility::{
    IUIAutomationElement, IUIAutomationInvokePattern, UIA_InvokePatternId,
};
use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

use crate::uia::UiaNode;

fn refusal(code: BrowserRefusalCode, message: impl Into<String>) -> BrowserRefusal {
    BrowserRefusal::new(code, message)
}

// 【補足】UIA ノードの name/value/automation_id/help_text を空白区切りで連結し、
// 前後の空白除去・小文字化した文字列を返す。文言比較を大文字小文字に依存させないため。
fn normalized_text(node: &UiaNode) -> String {
    [
        node.name.as_deref(),
        node.value.as_deref(),
        node.automation_id.as_deref(),
        node.help_text.as_deref(),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" ")
    .trim()
    .to_ascii_lowercase()
}

// 【補足】walk_tree() が返したノードは COM オブジェクト（IUIAutomationElement）の生ポインター
// （element_ptr）を保持している。from_raw で所有権を取り戻して drop し、COM の参照カウントを
// 解放する。呼び忘れるとメモリ（COM 参照）リークになるため、handle() ではどの分岐でも呼ぶ。
fn release_nodes(nodes: &[UiaNode]) {
    for node in nodes.iter().filter(|node| node.element_ptr != 0) {
        unsafe { drop(IUIAutomationElement::from_raw(node.element_ptr as *mut _)) };
    }
}

// 【補足】親をたどり、祖先に "Document"（Web ページ本体）があれば true。
// ループ回数を nodes.len() に制限し、親子関係が循環していても無限ループしない。
// 上限まで回り切った（構造が不正）場合は安全側に倒して true（＝信頼しない）を返す。
fn is_in_web_content(nodes: &[UiaNode], node: &UiaNode) -> bool {
    let mut parent = node.parent_element_index;
    for _ in 0..nodes.len() {
        let Some(parent_index) = parent else {
            return false;
        };
        let Some(parent_node) = nodes
            .iter()
            .find(|candidate| candidate.element_index == Some(parent_index))
        else {
            return false;
        };
        if parent_node.control_type.eq_ignore_ascii_case("Document") {
            return true;
        }
        parent = parent_node.parent_element_index;
    }
    true
}

// 【補足】ブラウザー自身の UI（タブ・ダイアログ等）に属すると判断できるノードだけを返す。
// Web コンテンツ由来のノードは、ページ作者が自由に作れるため信頼しない。
// 戻り値型 `impl Iterator<...>` は「具体的な型名を隠したイテレーター」を返す Rust の記法。
fn trusted_prompt_nodes(nodes: &[UiaNode]) -> impl Iterator<Item = &UiaNode> {
    nodes.iter().filter(|node| {
        !node.in_web_content
            && !node.control_type.eq_ignore_ascii_case("Document")
            && !is_in_web_content(nodes, node)
    })
}

// 【補足】信頼できるノードの中に、Chromium のリモートデバッグ同意ダイアログが表示されているか。
// タイトル文言の完全一致に加え、本文に含まれるはずの 3 つのフレーズを全部確認する
// （似た別のダイアログを誤って同意対象にしないため）。英語 UI 前提の判定である点に注意。
fn remote_debugging_prompt_present(nodes: &[UiaNode]) -> bool {
    let has_title =
        trusted_prompt_nodes(nodes).any(|node| normalized_text(node) == "allow remote debugging?");
    let body = trusted_prompt_nodes(nodes)
        .map(normalized_text)
        .collect::<Vec<_>>()
        .join(" ");
    has_title
        && body.contains("external app wants full control")
        && body.contains("saved data, cookies and site data")
        && body.contains("navigate to any url")
}

// 【補足】押すべき「Allow」ボタンの element_ptr を探す。
// - ダイアログが無い / ボタンが無い → Ok(None)（まだ表示されていない可能性があるので再試行）
// - ちょうど 1 つ → Ok(Some(ptr))
// - 2 つ以上 → どれが本物か判断できないため Err で拒否（曖昧なら押さない）
fn exact_allow_button(nodes: &[UiaNode]) -> Result<Option<usize>, BrowserRefusal> {
    if !remote_debugging_prompt_present(nodes) {
        return Ok(None);
    }
    let matches = trusted_prompt_nodes(nodes)
        .filter(|node| {
            node.control_type == "Button"
                && normalized_text(node) == "allow"
                && node.actions.iter().any(|action| action == "invoke")
                && node.element_ptr != 0
        })
        .map(|node| node.element_ptr)
        .collect::<Vec<_>>();
    match matches.as_slice() {
        [] => Ok(None),
        [element] => Ok(Some(*element)),
        _ => Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "multiple exact Allow actions matched the browser consent prompt",
        )),
    }
}

// 【補足】UIA の InvokePattern でボタンを「押す」（マウス操作ではなくアクセシビリティ API 経由）。
// from_raw で一時的に COM オブジェクトとして扱い、最後に mem::forget で drop を抑止する。
// ポインターの所有権は nodes 側にあり、後で release_nodes() が解放するため、ここで解放すると
// 二重解放になる。unsafe fn なのは、渡されたポインターが有効であることを呼び出し側が保証する必要があるため。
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
            format!("the exact browser consent action failed: {error}"),
        )
    })
}

// 【補足】ウィンドウ（HWND）を所有するプロセスが、承認済みのブラウザー PID のままかを確認する。
// ウィンドウが閉じられて別プロセスに同じハンドル値が再利用された場合などに、
// 無関係なアプリのボタンを押さないための防御。
fn prove_window_owner(hwnd: u64, pid: u32) -> Result<(), BrowserRefusal> {
    let mut owner = 0u32;
    unsafe { GetWindowThreadProcessId(HWND(hwnd as *mut _), Some(&mut owner)) };
    if owner != pid {
        return Err(refusal(
            BrowserRefusalCode::BrowserBindingStale,
            "the approved browser window changed ownership before consent",
        ));
    }
    Ok(())
}

// 【補足】同意ダイアログを最大 4 秒間ポーリングして「Allow」を押すエントリーポイント。
// 手順:
// 1. request.pid を Windows の PID（u32）に変換し、ウィンドウ所有者を確認
// 2. ループ（100ms 間隔）:
//    a. 毎回ウィンドウ所有者を再確認（途中で入れ替わっていないか）
//    b. UIA ツリーの走査は COM の同期呼び出しで時間がかかるため spawn_blocking で
//       別スレッドに逃がし、非同期ランタイム（tokio）のスレッドを塞がない
//    c. Allow ボタンが一意に見つかれば押して Accepted を返す
//    d. 一度ダイアログを見たのに消えた → 利用者が自分で閉じた（拒否した）と判断して
//       BrowserConsentRevoked を返す
//    e. 期限切れならエラー
pub async fn handle(
    request: BrowserConsentRequest,
) -> Result<BrowserConsentOutcome, BrowserRefusal> {
    let pid = u32::try_from(request.pid).map_err(|_| {
        refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the approved browser pid is outside the Windows process-id range",
        )
    })?;
    prove_window_owner(request.window_id, pid)?;
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut saw_prompt = false;
    loop {
        prove_window_owner(request.window_id, pid)?;
        let hwnd = request.window_id;
        let tree = tokio::task::spawn_blocking(move || crate::uia::walk_tree(hwnd, None))
            .await
            .map_err(|error| {
                refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("could not inspect the browser consent UI: {error}"),
                )
            })?;
        let prompt_present = remote_debugging_prompt_present(&tree.nodes);
        saw_prompt |= prompt_present;
        match exact_allow_button(&tree.nodes) {
            Ok(Some(element)) => {
                let invoked = unsafe { invoke(element) };
                release_nodes(&tree.nodes);
                invoked?;
                return Ok(BrowserConsentOutcome::Accepted);
            }
            Ok(None) => release_nodes(&tree.nodes),
            Err(error) => {
                release_nodes(&tree.nodes);
                return Err(error);
            }
        }
        if saw_prompt && !prompt_present {
            return Err(refusal(
                BrowserRefusalCode::BrowserConsentRevoked,
                "the person dismissed the browser consent prompt",
            ));
        }
        if Instant::now() >= deadline {
            return Err(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!(
                    "no exact Chromium remote-debugging consent prompt appeared for reconnect attempt {}",
                    request.attempt
                ),
            ));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト用の UiaNode を作るヘルパー。element_ptr=7 はダミー値（実 COM オブジェクトではない）。
    // actions があれば element_index=0 を付け、無ければ None にする。
    fn node(control_type: &str, name: &str, actions: &[&str]) -> UiaNode {
        UiaNode {
            element_index: (!actions.is_empty()).then_some(0),
            control_type: control_type.to_owned(),
            name: Some(name.to_owned()),
            value: None,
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

    // 【補足】本物の Chromium 同意ダイアログを模したノード一式（Web コンテンツ外）。
    fn prompt() -> Vec<UiaNode> {
        vec![
            node("Text", "Allow remote debugging?", &[]),
            node(
                "Text",
                "An external app wants full control. This includes access to your saved data, cookies and site data, and the ability to navigate to any URL.",
                &[],
            ),
            node("Button", "Cancel", &["invoke"]),
            node("Button", "Allow", &["invoke"]),
        ]
    }

    // 【補足】ダイアログ全体（タイトル・本文・Cancel・Allow）が揃っていれば Allow（ptr=7）を返し、
    // Allow ボタン単体しかない（本物のダイアログと確認できない）場合は None になることを検証する。
    #[test]
    fn matcher_requires_exact_security_prompt_and_unique_allow_action() {
        assert_eq!(exact_allow_button(&prompt()).unwrap(), Some(7));
        assert_eq!(
            exact_allow_button(&[node("Button", "Allow", &["invoke"])]).unwrap(),
            None
        );
    }

    // 【補足】Allow ボタンが 2 つあると、どちらが本物か決められないため拒否されることを検証。
    #[test]
    fn matcher_refuses_ambiguous_allow_actions() {
        let mut nodes = prompt();
        nodes.push(node("Button", "Allow", &["invoke"]));
        assert_eq!(
            exact_allow_button(&nodes).unwrap_err().code,
            BrowserRefusalCode::BrowserWrongTargetRefused
        );
    }

    // 【補足】同じ文言のダイアログが Web ページ（Document 要素）の中に描かれている場合、
    // それはページによる偽装の可能性があるので無視され、None になることを検証（セキュリティ上重要）。
    #[test]
    fn matcher_ignores_a_spoofed_prompt_inside_web_content() {
        let mut nodes = prompt();
        nodes.insert(0, node("Document", "Example page", &[]));
        nodes[0].element_index = Some(42);
        for child in &mut nodes[1..] {
            child.parent_element_index = Some(42);
            child.in_web_content = true;
        }
        assert_eq!(exact_allow_button(&nodes).unwrap(), None);
    }
}
