//! Exact Linux AT-SPI handling for Chromium's browser-owned debugging consent.
//!
//! Chromium 自身が管理するデバッグの同意画面を、Linux の AT-SPI で正確に扱う。

// 【補足】このファイルの役割:
// AI エージェントが Chrome/Chromium に CDP（Chrome DevTools Protocol）で再接続しようとすると、
// Chromium が「Allow remote debugging?（リモートデバッグを許可しますか？）」という同意ダイアログを出す。
// このファイルは、その本物のダイアログを AT-SPI（Linux のアクセシビリティ API。画面上の UI 要素を
// ツリーとして取得・操作できる）で見つけ、「Allow」ボタンを押す処理を担う。
// - 呼び出し元: platform-linux/src/browser_platform.rs の同意処理（crate::browser_consent_ui::handle）。
// - セキュリティ上の要点: Web ページ内に描かれた偽のダイアログ（なりすまし）を押さないよう、
//   Web コンテンツ（document 要素）配下のノードは信頼しない。また、文言が完全一致しない場合や
//   Allow ボタンが一意に決まらない場合は押さずに拒否（BrowserRefusal）を返す。
// - 「Allow」を押す手段は 2 段階: まず AT-SPI のアクション実行、効かなければ XTest による実クリック。

use std::time::{Duration, Instant};

use cua_driver_core::browser::{
    BrowserConsentOutcome, BrowserConsentRequest, BrowserRefusal, BrowserRefusalCode,
};

use crate::atspi::AtspiNode;

fn refusal(code: BrowserRefusalCode, message: impl Into<String>) -> BrowserRefusal {
    BrowserRefusal::new(code, message)
}

// 【補足】ノードの name / value / description のうち存在するものを空白で連結し、
// 前後の空白を除いて小文字化した文字列を返す。文言比較を大文字小文字の差に左右されなくするため。
// `as_deref()` は Option<String> を Option<&str> に変換し、`flatten()` で None を取り除いている。
fn normalized_text(node: &AtspiNode) -> String {
    [
        node.name.as_deref(),
        node.value.as_deref(),
        node.description.as_deref(),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" ")
    .trim()
    .to_ascii_lowercase()
}

fn role_is(node: &AtspiNode, accepted: &[&str]) -> bool {
    let role = node.role.trim().to_ascii_lowercase();
    accepted.iter().any(|candidate| role == *candidate)
}

// 【補足】node の親を順にたどり、祖先に Web ページの文書要素（document web など）があるかを調べる。
// ある場合、そのノードは Web ページが描いた内容＝攻撃者が自由に作れる UI なので信頼できない。
// ループ回数を nodes.len() に制限しているのは、親参照が循環していても無限ループしないため。
// 判定の結論:
// - 親が無い / 親ノードが見つからない → ブラウザ側 UI とみなして false
// - 文書要素に到達 → true
// - 上限回数たどっても決着しない（循環など異常） → 安全側に倒して true（信頼しない）
fn is_in_web_content(nodes: &[AtspiNode], node: &AtspiNode) -> bool {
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
        if role_is(parent_node, &["document web", "document frame", "document"]) {
            return true;
        }
        parent = parent_node.parent_element_index;
    }
    true
}

// 【補足】ブラウザ自身の UI（Web コンテンツ外）に属すると判断できるノードだけを返すイテレータ。
// AT-SPI 取得時に付く in_web_content フラグ、自身のロール、祖先たどりの 3 重で Web 内容を除外する。
// `impl Iterator<Item = ...>` は「具体型は隠した上でイテレータを返す」という戻り値型の書き方。
fn trusted_prompt_nodes(nodes: &[AtspiNode]) -> impl Iterator<Item = &AtspiNode> {
    nodes.iter().filter(|node| {
        !node.in_web_content
            && !role_is(node, &["document web", "document frame", "document"])
            && !is_in_web_content(nodes, node)
    })
}

// 【補足】信頼できるノード群の中に、Chromium のリモートデバッグ同意ダイアログが表示されているかを判定する。
// タイトルの完全一致に加え、本文に固有の警告文言 3 つが全て含まれることを要求し、
// 別のダイアログ（似たタイトルの別機能など）を誤認しないようにしている。
fn remote_debugging_prompt_present(nodes: &[AtspiNode]) -> bool {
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

// 【補足】同意ダイアログ内の「Allow」ボタンの element_index（AT-SPI 上の要素番号）を一意に特定する。
// bounds は (element_index, x, y, width, height) の配列で、各要素の画面上の矩形。
// 戻り値:
// - Ok(None): ダイアログが無い、または Allow ボタンが見つからない（まだ表示途中の可能性あり）
// - Ok(Some(index)): 押すべきボタンが 1 つに決まった
// - Err(BrowserWrongTargetRefused): 候補が複数あり曖昧 → 誤ったボタンを押さないよう拒否
// 手順:
// 1. ダイアログが本物か remote_debugging_prompt_present() で確認
// 2. 信頼ノードから「ロールがボタン・文言が allow・アクションあり・index あり」のものを集める
// 3. 候補が複数でも、ロール・アクション・画面上の矩形がすべて同じなら、AT-SPI ツリー上で
//    同じ物理ボタンが別経路で重複して見えているだけと判断し、最も深い（depth 最大）ものを採用
// 4. それでも複数なら、診断用に候補の詳細を JSON で添えてエラーにする
fn exact_allow_button(
    nodes: &[AtspiNode],
    bounds: &[(usize, i32, i32, u32, u32)],
) -> Result<Option<usize>, BrowserRefusal> {
    if !remote_debugging_prompt_present(nodes) {
        return Ok(None);
    }
    let matches = trusted_prompt_nodes(nodes)
        .filter(|node| {
            role_is(node, &["push button", "button"])
                && normalized_text(node) == "allow"
                && !node.actions.is_empty()
                && node.element_index.is_some()
        })
        .map(|node| {
            (
                node.element_index.expect("filtered actionable index"),
                node.element_key,
                node.depth,
                node.role.clone(),
                node.actions.clone(),
                node.parent_element_index,
            )
        })
        .collect::<Vec<_>>();
    if matches.len() > 1 {
        let candidate_bounds = |element_index: usize| {
            bounds
                .iter()
                .find(|(index, _, _, width, height)| {
                    *index == element_index && *width > 0 && *height > 0
                })
                .map(|(_, x, y, width, height)| (*x, *y, *width, *height))
        };
        let first_bounds = candidate_bounds(matches[0].0);
        let same_physical_control = first_bounds.is_some()
            && matches.iter().all(|candidate| {
                candidate.3 == matches[0].3
                    && candidate.4 == matches[0].4
                    && candidate_bounds(candidate.0) == first_bounds
            });
        if same_physical_control {
            return Ok(matches
                .iter()
                .max_by_key(|candidate| candidate.2)
                .map(|candidate| candidate.0));
        }
    }
    match matches.as_slice() {
        [] => Ok(None),
        [(index, ..)] => Ok(Some(*index)),
        _ => Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "multiple exact Allow actions matched the browser consent prompt",
        )
        .with_detail(serde_json::json!({
            "candidates": matches.iter().map(|(element_index, element_key, depth, role, actions, parent_element_index)| {
                let parent = parent_element_index.and_then(|parent_index| nodes.iter().find(|node| node.element_index == Some(parent_index)));
                let bounds = bounds.iter().find(|(index, ..)| index == element_index);
                serde_json::json!({
                "element_index": element_index,
                "element_key": element_key,
                "depth": depth,
                "role": role,
                "actions": actions,
                "parent_element_index": parent_element_index,
                "parent_role": parent.map(|node| node.role.as_str()),
                "parent_name": parent.and_then(|node| node.name.as_deref()),
                "bounds": bounds.map(|(_, x, y, width, height)| serde_json::json!({"x": x, "y": y, "width": width, "height": height})),
            })}).collect::<Vec<_>>()
        }))),
    }
}

// 【補足】利用者が承認したブラウザのウィンドウ（X11 の window ID）が、今も同じプロセス（pid）に
// 属していることを確認する。ウィンドウが閉じられて別プロセスが同じ ID を再利用した場合などに、
// 無関係なアプリの「Allow」を押してしまうのを防ぐ。所有が崩れていれば BrowserBindingStale を返す。
fn prove_window_owner(pid: u32, window_id: u64) -> Result<(), BrowserRefusal> {
    let owned = crate::x11::list_windows(Some(pid))
        .into_iter()
        .any(|window| window.xid == window_id);
    if !owned {
        return Err(refusal(
            BrowserRefusalCode::BrowserBindingStale,
            "the approved browser window changed ownership before consent",
        ));
    }
    Ok(())
}

// 【補足】対象ウィンドウを一時的に前面（フォアグラウンド）にした状態で body を実行するラッパー。
// 実マウスクリックは画面上で最前面のウィンドウに届くため、クリック前に前面化が必要。
// 80 は前面化を待つ時間（ミリ秒）と思われる【推測】。_pid は現状未使用（他 OS 実装との引数合わせ）【推測】。
fn with_target_foreground<T>(
    _pid: u32,
    window_id: u64,
    body: impl FnOnce() -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    {
        crate::input::with_x11_foreground(window_id, 80, body)
    }
}

// 【補足】ボタンの画面上の矩形から中心座標を計算する。幅・高さが 1 以下（実質見えない）なら
// クリック位置が信用できないためエラー。i32 への変換や加算のオーバーフローも checked_* で検出する。
fn exact_button_center(
    bounds: &[(usize, i32, i32, u32, u32)],
    element_index: usize,
) -> anyhow::Result<(i32, i32)> {
    let (_, x, y, width, height) = bounds
        .iter()
        .find(|(index, _, _, width, height)| *index == element_index && *width > 1 && *height > 1)
        .ok_or_else(|| anyhow::anyhow!("the exact Allow action had empty screen bounds"))?;
    let center_x = x
        .checked_add(i32::try_from(width / 2)?)
        .ok_or_else(|| anyhow::anyhow!("Allow button center x overflowed"))?;
    let center_y = y
        .checked_add(i32::try_from(height / 2)?)
        .ok_or_else(|| anyhow::anyhow!("Allow button center y overflowed"))?;
    Ok((center_x, center_y))
}

// 【補足】AT-SPI のアクション実行で同意できなかった場合の 2 段目の手段。
// Chromium は自動操作による同意を受け付けない場合があるため、XTest 拡張で OS レベルの
// 「本物の」マウスクリック（trusted click）を送る。前面化した状態で AT-SPI ツリーを取り直し、
// Allow ボタンを再特定してから中心をクリックすることで、古い座標を押す事故を避けている。
fn trusted_allow_click(pid: u32, window_id: u64) -> anyhow::Result<()> {
    with_target_foreground(pid, window_id, || {
        let tree = crate::atspi::walk_tree(pid, window_id, None);
        let index = exact_allow_button(&tree.nodes, &tree.bounds)
            .map_err(|error| anyhow::anyhow!(error.message))?
            .ok_or_else(|| {
                anyhow::anyhow!("the exact Chromium remote-debugging consent action became stale")
            })?;
        let (center_x, center_y) = exact_button_center(&tree.bounds, index)?;
        {
            crate::input::send_click_xtest_desktop(center_x, center_y, 1, 1)
        }
    })
}

// 【補足】同意ダイアログ処理の入口（browser_platform.rs から呼ばれる async 関数）。
// 50ms 間隔でポーリングし、ダイアログの状態に応じて次のように動く:
// 1. 毎周回、ウィンドウ所有者を再確認し、AT-SPI ツリーを取得する
//    （AT-SPI 呼び出しはブロッキングなので tokio::task::spawn_blocking で別スレッドに逃がし、
//     非同期ランタイムのスレッドを塞がないようにしている）
// 2. Allow ボタンが見つかり未操作なら、AT-SPI のアクション（perform_action）で押す
// 3. 押してから 150ms 以上経ってもボタンが残っていれば、XTest の実クリックを 1 回だけ試す
// 4. 一度ダイアログを見た後に消えたら: 押していれば Accepted、押していなければ
//    利用者が自分で閉じた（拒否した）とみなして BrowserConsentRevoked
// 5. 4 秒経ってもダイアログが出なければ BrowserWrongTargetRefused で諦める
// 【補足】期限チェックは `None` の分岐にしか無いため、ボタンが見え続ける限りループは続く。
pub async fn handle(
    request: BrowserConsentRequest,
) -> Result<BrowserConsentOutcome, BrowserRefusal> {
    let pid = u32::try_from(request.pid).map_err(|_| {
        refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "the approved browser pid is outside the Linux process-id range",
        )
    })?;
    prove_window_owner(pid, request.window_id)?;
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut saw_prompt = false;
    let mut accessibility_action_at = None;
    let mut trusted_click_attempted = false;
    loop {
        prove_window_owner(pid, request.window_id)?;
        let window_id = request.window_id;
        let tree =
            tokio::task::spawn_blocking(move || crate::atspi::walk_tree(pid, window_id, None))
                .await
                .map_err(|error| {
                    refusal(
                        BrowserRefusalCode::BrowserRouteUnavailable,
                        format!("could not inspect the browser consent UI: {error}"),
                    )
                })?;
        let prompt_present = remote_debugging_prompt_present(&tree.nodes);
        saw_prompt |= prompt_present;
        match exact_allow_button(&tree.nodes, &tree.bounds)? {
            Some(index) if accessibility_action_at.is_none() => {
                tokio::task::spawn_blocking(move || crate::atspi::perform_action(pid, index))
                    .await
                    .map_err(|error| {
                        refusal(
                            BrowserRefusalCode::BrowserRouteUnavailable,
                            format!("could not dispatch the exact browser consent action: {error}"),
                        )
                    })?
                    .map_err(|error| {
                        refusal(
                            BrowserRefusalCode::BrowserWrongTargetRefused,
                            format!("the exact browser consent action failed: {error}"),
                        )
                    })?;
                accessibility_action_at = Some(Instant::now());
            }
            Some(_)
                if !trusted_click_attempted
                    && accessibility_action_at.is_some_and(|attempted| {
                        attempted.elapsed() >= Duration::from_millis(150)
                    }) =>
            {
                let window_id = request.window_id;
                tokio::task::spawn_blocking(move || trusted_allow_click(pid, window_id))
                    .await
                    .map_err(|error| {
                        refusal(
                            BrowserRefusalCode::BrowserRouteUnavailable,
                            format!(
                                "could not dispatch the trusted browser consent click: {error}"
                            ),
                        )
                    })?
                    .map_err(|error| {
                        refusal(
                            BrowserRefusalCode::BrowserWrongTargetRefused,
                            format!("the trusted browser consent click failed: {error}"),
                        )
                    })?;
                trusted_click_attempted = true;
            }
            None if saw_prompt && !prompt_present => {
                if accessibility_action_at.is_some() {
                    return Ok(BrowserConsentOutcome::Accepted);
                }
                return Err(refusal(
                    BrowserRefusalCode::BrowserConsentRevoked,
                    "the person dismissed the browser consent prompt",
                ));
            }
            None if Instant::now() >= deadline => {
                return Err(refusal(
                    BrowserRefusalCode::BrowserWrongTargetRefused,
                    format!(
                        "no exact Chromium remote-debugging consent prompt appeared for reconnect attempt {}",
                        request.attempt
                    ),
                ));
            }
            _ => {}
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト用の AtspiNode を作るヘルパー。アクションを持つノードだけ element_index=7 を付ける
    // （実際の AT-SPI でも操作可能な要素にだけ index が振られる挙動を模している）。
    fn node(role: &str, name: &str, actions: &[&str]) -> AtspiNode {
        AtspiNode {
            element_index: (!actions.is_empty()).then_some(7),
            role: role.to_owned(),
            name: Some(name.to_owned()),
            value: None,
            checked: None,
            enabled: None,
            selected: None,
            focused: None,
            description: None,
            actions: actions.iter().map(|value| (*value).to_owned()).collect(),
            element_key: 0,
            depth: 0,
            parent_element_index: None,
            in_web_content: false,
            identity: None,
        }
    }

    // 【補足】本物の Chromium 同意ダイアログを模したノード列（タイトル・本文・Cancel・Allow）。
    fn prompt() -> Vec<AtspiNode> {
        vec![
            node("heading", "Allow remote debugging?", &[]),
            node(
                "static",
                "An external app wants full control. This includes access to your saved data, cookies and site data, and the ability to navigate to any URL.",
                &[],
            ),
            node("push button", "Cancel", &["click"]),
            node("push button", "Allow", &["click"]),
        ]
    }

    // 【補足】本物のダイアログでは Allow が見つかり、ダイアログ文言が無い単独の Allow ボタンは
    // 無視されること（他画面の Allow を誤って押さないこと）を検証する。
    #[test]
    fn matcher_requires_exact_security_prompt_and_unique_allow_action() {
        assert_eq!(exact_allow_button(&prompt(), &[]).unwrap(), Some(7));
        assert!(
            exact_allow_button(&[node("push button", "Allow", &["click"])], &[])
                .unwrap()
                .is_none()
        );
    }

    // 【補足】Allow ボタンが 2 つあり、同一の物理ボタンと証明できない（bounds が無い）場合は
    // どちらも押さずに BrowserWrongTargetRefused で拒否することを検証する。
    #[test]
    fn matcher_refuses_ambiguous_allow_actions() {
        let mut nodes = prompt();
        nodes.push(node("push button", "Allow", &["click"]));
        assert_eq!(
            exact_allow_button(&nodes, &[]).unwrap_err().code,
            BrowserRefusalCode::BrowserWrongTargetRefused
        );
    }

    // 【補足】同じ画面矩形を持つ 2 つの Allow ノード（AT-SPI ツリーの重複経路）は 1 つのボタンとみなし、
    // より深い方（index 8, depth 2）が選ばれることを検証する。
    #[test]
    fn matcher_collapses_duplicate_atspi_paths_for_one_physical_button() {
        let mut nodes = prompt();
        let mut duplicate = node("push button", "Allow", &["click"]);
        duplicate.element_index = Some(8);
        duplicate.element_key = 8;
        duplicate.depth = 2;
        nodes.last_mut().unwrap().depth = 1;
        nodes.push(duplicate);
        let bounds = vec![(7, 10, 20, 80, 30), (8, 10, 20, 80, 30)];
        assert_eq!(exact_allow_button(&nodes, &bounds).unwrap(), Some(8));
    }

    // 【補足】セキュリティ上最重要のテスト。Web ページ（document web）の中に同じ文言のダイアログを
    // 偽装しても、Web コンテンツ配下のノードは信頼されず Allow を押さない（None）ことを検証する。
    #[test]
    fn matcher_ignores_a_spoofed_prompt_inside_web_content() {
        let mut nodes = prompt();
        let mut document = node("document web", "Example page", &[]);
        document.element_index = Some(42);
        nodes.insert(0, document);
        for child in &mut nodes[1..] {
            child.parent_element_index = Some(42);
            child.in_web_content = true;
        }
        assert_eq!(exact_allow_button(&nodes, &[]).unwrap(), None);
    }

    // 【補足】中心座標の計算 (10+80/2, 20+30/2) = (50, 35) と、幅 1 以下や index 不一致ではエラーになることを検証する。
    #[test]
    fn exact_button_center_requires_nonempty_bounds() {
        assert_eq!(
            exact_button_center(&[(7, 10, 20, 80, 30)], 7).unwrap(),
            (50, 35)
        );
        assert!(exact_button_center(&[(7, 10, 20, 1, 30)], 7).is_err());
        assert!(exact_button_center(&[(8, 10, 20, 80, 30)], 7).is_err());
    }
}
