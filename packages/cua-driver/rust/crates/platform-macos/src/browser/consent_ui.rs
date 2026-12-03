//! Exact macOS handling for Chrome's browser-owned remote-debugging consent.
//!
//! Chrome 自身が表示するリモートデバッグの同意画面を macOS 上で厳密に識別して扱う。

use std::time::{Duration, Instant};
use std::{collections::HashSet, iter};

use core_foundation::base::{CFRelease, CFTypeRef};
use cua_driver_core::browser::{
    BrowserConsentOutcome, BrowserConsentRequest, BrowserRefusal, BrowserRefusalCode,
};

use crate::ax::bindings::{kAXErrorSuccess, perform_action, AXUIElementRef};
use crate::ax::tree::{walk_tree_bounded, AXNode, DEFAULT_MAX_DEPTH};

// 【補足】このファイルの役割: 既存の Chrome プロファイルに CDP で接続するとき Chrome が出す
// 「Allow remote debugging?（リモートデバッグを許可しますか？）」シートを、アクセシビリティ（AX）API で
// 見つけて「Allow」ボタンを押す。利用者が事前に承認した操作の代行であり、誤ったボタンを押さないことが最重要。
// - 呼び出し元: browser/platform.rs の handle_existing_profile_consent()（cua-driver-core の
//   browser/engine.rs・prepare.rs が再接続時に呼ぶ）。
// - 安全策: 対象 PID・承認済みウィンドウに限定する／AXSheet 内でリモートデバッグの文言がある場合だけ／
//   「Allow」に意味的に一致する押下可能なボタンがちょうど 1 つの場合だけ押す。曖昧なら押さずに拒否する。
// - AX ノードは CoreFoundation の参照（element_ptr）を保持しているので、使い終わったら必ず
//   release_actionable_nodes() で CFRelease する（Rust の所有権管理の外にある手動解放）。

// Large Chromium pages can put the browser-owned consent sheet after the
// ordinary 2,000-node snapshot cap. Keep this privileged scan bounded while
// allowing enough headroom to inspect Chrome's top-level sheet on pages such
// as Gmail. The matcher below still requires one exact AXSheet and one exact
// semantic Allow action before it will press anything.
//
// 日本語
// 大きな Chromium のページでは、ブラウザー自身の同意シートが通常の 2,000 ノードのスナップショット上限より
// 後ろに来ることがある。この特権的な走査には上限を残しつつ、Gmail のようなページでも Chrome の
// 最上位シートを調べられるだけの余裕を持たせる。下の照合処理は、何かを押す前に、厳密に 1 つの
// AXSheet と、意味的に「許可」を表す厳密に 1 つの操作を要求する。
const CONSENT_MAX_ELEMENTS: usize = 5_000;

// 【補足】拒否結果（BrowserRefusal）を作る短縮ヘルパー。`impl Into<String>` で &str も String も受け取れる。
fn refusal(code: BrowserRefusalCode, message: impl Into<String>) -> BrowserRefusal {
    BrowserRefusal::new(code, message)
}

// 【補足】ノードの title / value / description / help をつなげ、前後空白を除いて小文字化した文字列。
// 照合を表記揺れ（大文字小文字、どの属性に文言が入っているか）に強くするため。
fn normalized_text(node: &AXNode) -> String {
    [
        node.title.as_deref(),
        node.value.as_deref(),
        node.description.as_deref(),
        node.help.as_deref(),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" ")
    .trim()
    .to_ascii_lowercase()
}

// 【補足】walk_tree_bounded() が保持（retain）した操作可能ノードの AXUIElement 参照を解放する。
// element_index が Some のノードだけが参照を持つ。解放しないとメモリリークになる。
fn release_actionable_nodes(nodes: &[AXNode]) {
    for node in nodes.iter().filter(|node| node.element_index.is_some()) {
        unsafe { CFRelease(node.element_ptr as CFTypeRef) };
    }
}

// 【補足】同意シートを探すウィンドウの候補 ID 一覧を作る。
// 先頭は必ず承認済みのウィンドウ、続いて同じ PID の通常ウィンドウを前面順に並べる。
// タイトルが空・大きさ 0 のウィンドウや、「Allow remote debugging?」という題名の別ウィンドウは除外する
// （シートはウィンドウに付属する AXSheet として探すため）。HashSet で重複を取り除く。
fn consent_surface_ids(
    windows: impl IntoIterator<Item = crate::windows::WindowInfo>,
    pid: i32,
    approved_window_id: u32,
) -> Vec<u32> {
    let mut windows = windows
        .into_iter()
        .filter(|window| {
            window.pid == pid
                && window.title != "Allow remote debugging?"
                && !window.title.trim().is_empty()
                && window.bounds.width > 0.0
                && window.bounds.height > 0.0
        })
        .collect::<Vec<_>>();
    windows.sort_by_key(|window| std::cmp::Reverse(window.z_index));
    let mut seen = HashSet::new();
    iter::once(approved_window_id)
        .chain(windows.into_iter().map(|window| window.window_id))
        .filter(|window_id| seen.insert(*window_id))
        .collect()
}

// 【補足】ノード列（深さ優先順で並んだ AX ツリー）の中に、リモートデバッグの文言を含む AXSheet があるか。
// シートの「子孫範囲」は、シートの次から、深さがシート以下に戻るノードの手前まで、として求めている。
fn remote_debugging_sheet_present(nodes: &[AXNode]) -> bool {
    nodes.iter().enumerate().any(|(sheet_index, sheet)| {
        if sheet.role != "AXSheet" {
            return false;
        }
        let end = nodes
            .iter()
            .enumerate()
            .skip(sheet_index + 1)
            .find(|(_, node)| node.depth <= sheet.depth)
            .map_or(nodes.len(), |(index, _)| index);
        nodes[sheet_index..end].iter().any(|node| {
            let text = normalized_text(node);
            text.contains("remote debugging") || text.contains("remote-debugging")
        })
    })
}

// 【補足】押してよい「Allow」ボタンを 1 つに特定する。
// 1. AXSheet ごとに子孫範囲を取り出し、リモートデバッグの文言がないシートは無視する。
// 2. その中の AXPress 可能な AXButton のうち、ラベルが "allow" / "allow remote debugging"、
//    または identifier に allow と（debug か confirm）を含むものを候補にする。
// 3. 候補 0 件 → Ok(None)（まだ出ていない）、1 件 → その要素ポインター、2 件以上 → 曖昧なので拒否。
fn exact_allow_button(nodes: &[AXNode]) -> Result<Option<usize>, BrowserRefusal> {
    let mut matches = Vec::new();
    for (sheet_index, sheet) in nodes
        .iter()
        .enumerate()
        .filter(|(_, node)| node.role == "AXSheet")
    {
        let end = nodes
            .iter()
            .enumerate()
            .skip(sheet_index + 1)
            .find(|(_, node)| node.depth <= sheet.depth)
            .map_or(nodes.len(), |(index, _)| index);
        let sheet_nodes = &nodes[sheet_index..end];
        let prompt_is_remote_debugging = sheet_nodes.iter().any(|node| {
            let text = normalized_text(node);
            text.contains("remote debugging") || text.contains("remote-debugging")
        });
        if !prompt_is_remote_debugging {
            continue;
        }
        for node in sheet_nodes {
            if node.role != "AXButton" || !node.actions.iter().any(|action| action == "AXPress") {
                continue;
            }
            let label = normalized_text(node);
            let identifier = node
                .identifier
                .as_deref()
                .unwrap_or_default()
                .to_ascii_lowercase();
            let semantic_allow = matches!(label.as_str(), "allow" | "allow remote debugging")
                || (identifier.contains("allow")
                    && (identifier.contains("debug") || identifier.contains("confirm")));
            if semantic_allow {
                matches.push(node.element_ptr);
            }
        }
    }
    match matches.as_slice() {
        [] => Ok(None),
        [element] => Ok(Some(*element)),
        _ => Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "multiple semantic allow actions matched the browser consent sheet",
        )),
    }
}

// 【補足】同意シートを処理するメインループ（最大 4 秒、100ms 間隔でポーリング）。各周回で:
// 1. 候補ウィンドウの AX ツリーを取得する（同期 API なので spawn_blocking で別スレッド実行）。
// 2. シートが見えているか（prompt_present）と、押すべきボタン候補を集める。
// 3. 照合エラー／候補が複数 → 拒否。候補 1 つ → AXPress して accepted_prompt=true にし、次の周回へ
//    （複数のシートが積まれている場合があるので、すべて消えるまで確認を続ける）。
// 4. 押した後にシートが消えた → Accepted。押す前にシートが消えた（利用者が閉じた）→ BrowserConsentRevoked。
// 5. 期限切れ → シートが現れなかったとして拒否。
// どの経路でも、取得したノード参照は返す前に解放する。
pub async fn handle(
    request: BrowserConsentRequest,
) -> Result<BrowserConsentOutcome, BrowserRefusal> {
    let pid = i32::try_from(request.pid).map_err(|_| {
        refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the approved browser pid is outside the macOS process-id range",
        )
    })?;
    let window_id = u32::try_from(request.window_id).map_err(|_| {
        refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the approved browser window is outside the macOS window-id range",
        )
    })?;
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut saw_prompt = false;
    let mut accepted_prompt = false;
    loop {
        let trees = tokio::task::spawn_blocking(move || {
            consent_surface_ids(crate::windows::all_windows(), pid, window_id)
                .into_iter()
                .map(|candidate_window_id| {
                    walk_tree_bounded(
                        pid,
                        Some(candidate_window_id),
                        None,
                        CONSENT_MAX_ELEMENTS,
                        DEFAULT_MAX_DEPTH,
                    )
                    .nodes
                })
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not inspect the browser consent UI: {error}"),
            )
        })?;
        let prompt_present = trees
            .iter()
            .any(|nodes| remote_debugging_sheet_present(nodes));
        saw_prompt |= prompt_present;
        let mut candidates = Vec::new();
        let mut matcher_error = None;
        for nodes in &trees {
            match exact_allow_button(nodes) {
                Ok(Some(element)) => candidates.push(element),
                Ok(None) => {}
                Err(error) => {
                    matcher_error = Some(error);
                    break;
                }
            }
        }
        candidates.sort_unstable();
        candidates.dedup();
        if let Some(error) = matcher_error {
            for nodes in &trees {
                release_actionable_nodes(nodes);
            }
            return Err(error);
        }
        if let [element] = candidates.as_slice() {
            let pressed = unsafe { perform_action(*element as AXUIElementRef, "AXPress") };
            for nodes in &trees {
                release_actionable_nodes(nodes);
            }
            if pressed != kAXErrorSuccess {
                return Err(refusal(
                    BrowserRefusalCode::BrowserWrongTargetRefused,
                    "the exact browser consent action became stale before AXPress",
                ));
            }
            // Chrome can queue more than one browser-owned consent sheet when
            // an earlier connection attempt was interrupted. Do not report
            // acceptance merely because AXPress returned success: keep
            // inspecting the exact approved process until every matching
            // sheet is gone, or the bounded deadline/ambiguity checks refuse.
            // 以前の接続試行が中断されると、Chrome はブラウザー自身の同意シートを複数積むことがある。
            // AXPress が成功を返しただけで承諾済みと報告しない。対象として承認されたプロセスを調べ続け、
            // 一致するシートがすべて消えるか、期限や曖昧さの確認で拒否されるまで繰り返す。
            accepted_prompt = true;
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        }
        for nodes in &trees {
            release_actionable_nodes(nodes);
        }
        if candidates.len() > 1 {
            return Err(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "multiple Chrome-owned remote-debugging consent sheets exposed semantic allow actions",
            ));
        }
        if accepted_prompt && !prompt_present {
            return Ok(BrowserConsentOutcome::Accepted);
        }
        if saw_prompt && !prompt_present {
            return Err(refusal(
                BrowserRefusalCode::BrowserConsentRevoked,
                "the person dismissed the browser consent sheet",
            ));
        }
        if Instant::now() >= deadline {
            return Err(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!(
                    "no exact Chrome remote-debugging consent sheet appeared for reconnect attempt {}",
                    request.attempt
                ),
            ));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

// 【補足】単体テスト。実際の Chrome は使わず、AXNode を手で組み立てて照合ロジックだけを検証する。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト用 AXNode を作るヘルパー。actions があれば操作可能ノードとし、element_ptr は常に 7。
    fn node(role: &str, depth: usize, title: Option<&str>, actions: &[&str]) -> AXNode {
        AXNode {
            element_index: (!actions.is_empty()).then_some(0),
            role: role.to_owned(),
            title: title.map(str::to_owned),
            value: None,
            description: None,
            identifier: None,
            rich_text: None,
            url: None,
            title_ui_element: None,
            selectable: false,
            table_row: false,
            help: None,
            actions: actions.iter().map(|value| (*value).to_owned()).collect(),
            element_ptr: 7,
            identity: None,
            depth,
            parent_element_index: None,
            frame: None,
            value_state: None,
            value_description: None,
            min_value: None,
            max_value: None,
            enabled: None,
            selected: None,
            in_web_content: false,
            focused: None,
            focusable_or_selectable: false,
        }
    }

    // 【補足】シート内に Cancel と Allow がある正常ケースでは Allow（ptr=7）だけが選ばれ、
    // シートの外にある Allow ボタンは無視されること。
    #[test]
    fn matcher_requires_sheet_prompt_and_unique_press_action() {
        let nodes = vec![
            node("AXWindow", 0, Some("Chrome"), &[]),
            node("AXSheet", 1, Some("Allow remote debugging?"), &[]),
            node("AXButton", 2, Some("Cancel"), &["AXPress"]),
            node("AXButton", 2, Some("Allow"), &["AXPress"]),
        ];
        assert_eq!(exact_allow_button(&nodes).unwrap(), Some(7));

        let no_sheet = vec![node("AXButton", 1, Some("Allow"), &["AXPress"])];
        assert_eq!(exact_allow_button(&no_sheet).unwrap(), None);
    }

    // 【補足】Allow ボタンが 2 つあると、どちらも押さずに BrowserWrongTargetRefused で拒否すること。
    #[test]
    fn matcher_refuses_ambiguous_allow_actions() {
        let nodes = vec![
            node("AXSheet", 1, Some("Allow remote debugging?"), &[]),
            node("AXButton", 2, Some("Allow"), &["AXPress"]),
            node("AXButton", 2, Some("Allow"), &["AXPress"]),
        ];
        assert_eq!(
            exact_allow_button(&nodes).unwrap_err().code,
            BrowserRefusalCode::BrowserWrongTargetRefused
        );
    }

    // 【補足】候補ウィンドウ順: 承認済み(7) が先頭、次に前面の通常ウィンドウ(8)。題名が
    // 「Allow remote debugging?」のウィンドウ(9) は z_index が最大でも除外されること。
    #[test]
    fn consent_surfaces_keep_approved_window_then_frontmost_normal_windows() {
        let window = |window_id, title: &str, z_index| crate::windows::WindowInfo {
            window_id,
            pid: 42,
            app_name: "Google Chrome".to_owned(),
            title: title.to_owned(),
            bounds: crate::windows::WindowBounds {
                x: 0.0,
                y: 0.0,
                width: 1200.0,
                height: 800.0,
            },
            layer: 0,
            z_index,
            is_on_screen: true,
            current_space_id: None,
            on_current_space: Some(true),
            space_ids: None,
        };
        assert_eq!(
            consent_surface_ids(
                [
                    window(7, "Approved", 10),
                    window(8, "Frontmost", 30),
                    window(9, "Allow remote debugging?", 40),
                ],
                42,
                7,
            ),
            vec![7, 8]
        );
    }
}
