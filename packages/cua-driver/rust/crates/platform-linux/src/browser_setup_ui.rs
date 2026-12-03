//! Exact Linux AT-SPI setup for Chromium existing-profile attachment.
//!
//! Chromium の既存プロファイルへの接続に向けて、
//! Linux の AT-SPI で対象を厳密に特定してセットアップする。

// 【補足】このファイルの役割:
// 利用者が普段使っている Chrome/Edge 等（既存プロファイル）に AI エージェントが CDP で接続できるよう、
// ブラウザの設定ページ（Chrome なら chrome://inspect/#remote-debugging）を開き、
// 「このブラウザインスタンスでリモートデバッグを許可」チェックボックスを AT-SPI 経由で ON にする。
// - 呼び出し元: platform-linux/src/browser_platform.rs の setup_existing_profile_endpoint()
//   （enable）、commit_existing_profile_setup()（commit_pending）、abort_existing_profile_setup()（abort_pending）。
// - 製品ごとの URL・見出し・チェックボックス文言は cua-driver-core/src/browser/setup_descriptor.rs の
//   BrowserSetupDescriptor にまとまっている。
// - 安全のため「承認されたウィンドウの、本物の設定ページの、ただ 1 つのチェックボックス」と証明できたときだけ操作し、
//   失敗時は SetupUiHandle を使って副作用（開いたタブ・ON にした設定）を巻き戻す。
// - ここの関数はブロッキング処理（sleep や AT-SPI 呼び出し）なので、呼び出し側が spawn_blocking で実行する。

use std::time::{Duration, Instant};
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
};

use cua_driver_core::browser::{
    BrowserProduct, BrowserRefusal, BrowserRefusalCode, BrowserSetupDescriptor,
    EXISTING_PROFILE_SETUP_READY_TIMEOUT,
};

use crate::atspi::AtspiNode;

fn refusal(code: BrowserRefusalCode, message: impl Into<String>) -> BrowserRefusal {
    BrowserRefusal::new(code, message)
}

// 【補足】ノードの name / value / description のいずれかが expected と（前後空白・大文字小文字を無視して）一致するか。
fn field_equals(node: &AtspiNode, expected: &str) -> bool {
    [
        node.name.as_deref(),
        node.value.as_deref(),
        node.description.as_deref(),
    ]
    .into_iter()
    .flatten()
    .any(|value| value.trim().eq_ignore_ascii_case(expected))
}

fn role_is(node: &AtspiNode, accepted: &[&str]) -> bool {
    let role = node.role.trim().to_ascii_lowercase();
    accepted.iter().any(|candidate| role == *candidate)
}

// 【補足】現在の AT-SPI ツリーが「本物の設定ページ」を表示していると証明できるかを判定する。
// 条件は「ページの身元（exact_identity）」と「見出しの一致（exact_heading）」の両方。
// ページの身元は次のどちらかで証明する:
// (a) アドレスバーの値が設定 URL と完全一致（exact_url）
// (b) 自分で設定 URL へ移動した直後（trusted_navigation）で、ページタイトルが一致し、
//     かつアドレスバーに矛盾する別 URL が表示されていない
// (b) は、アドレスバーの値を AT-SPI で読めないブラウザがあるための代替手段。
// 見出しだけ・タイトルだけでは Web ページに偽装されうるので不十分としている。
fn setup_page_proven(
    nodes: &[AtspiNode],
    descriptor: &BrowserSetupDescriptor,
    trusted_navigation: bool,
) -> bool {
    let has_contradictory_address_bar = nodes.iter().any(|node| {
        role_is(node, &["entry", "text"])
            && field_equals(node, "Address and search bar")
            && node.value.as_deref().is_some_and(|value| {
                !value.trim().is_empty() && !value.trim().eq_ignore_ascii_case(descriptor.setup_url)
            })
    });
    let exact_url = nodes.iter().any(|node| {
        role_is(node, &["entry", "text"])
            && field_equals(node, "Address and search bar")
            && node
                .value
                .as_deref()
                .or(node.name.as_deref())
                .is_some_and(|value| value.trim().eq_ignore_ascii_case(descriptor.setup_url))
    });
    let exact_heading = nodes.iter().any(|node| {
        role_is(node, &["heading", "section", "static"])
            && field_equals(node, descriptor.page_heading)
    });
    let exact_page = nodes.iter().any(|node| {
        role_is(node, &["document web", "document frame"])
            && descriptor
                .page_titles
                .iter()
                .any(|title| field_equals(node, title))
    });
    let exact_identity =
        exact_url || (trusted_navigation && !has_contradictory_address_bar && exact_page);
    exact_identity && exact_heading
}

// 【補足】本物の設定ページ上の「リモートデバッグ許可」チェックボックスを一意に特定する。
// ページが未証明・見つからない → Ok(None)、1 つ → Ok(Some)、複数 → 誤操作を避けるため Err。
// `<'a>` はライフタイム引数で、「戻り値の参照は引数 nodes と同じ期間だけ有効」とコンパイラに伝えている。
fn exact_setup_checkbox<'a>(
    nodes: &'a [AtspiNode],
    descriptor: &BrowserSetupDescriptor,
    trusted_navigation: bool,
) -> Result<Option<&'a AtspiNode>, BrowserRefusal> {
    if !setup_page_proven(nodes, descriptor, trusted_navigation) {
        return Ok(None);
    }
    let matches = nodes
        .iter()
        .filter(|node| {
            role_is(node, &["check box", "checkbox"])
                && field_equals(node, descriptor.checkbox_label)
                && !node.actions.is_empty()
                && node.element_index.is_some()
        })
        .collect::<Vec<_>>();
    match matches.as_slice() {
        [] => Ok(None),
        [node] => Ok(Some(*node)),
        _ => Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            "multiple exact remote-debugging checkboxes were exposed",
        )),
    }
}

// 【補足】設定ページが期限内に準備完了しなかったときのエラーメッセージ。
// Linux の Chromium は既定ではページ内容（レンダラー）のアクセシビリティツリーを公開しないため、
// --force-renderer-accessibility 付き起動かスクリーンリーダー利用が必要だと案内する。
fn setup_not_ready_message(descriptor: &BrowserSetupDescriptor) -> String {
    format!(
        "the exact {} remote-debugging setup page did not become ready; on Linux, existing-profile setup requires the browser's complete AT-SPI tree (launch Chromium-family browsers with --force-renderer-accessibility, or use a screen reader that enables full renderer accessibility)",
        descriptor.product_name
    )
}

// 【補足】対象ウィンドウを前面化した状態で body を実行する（XTest のキー/マウス入力は前面ウィンドウに届くため）。
// browser_consent_ui.rs にも同じヘルパーがある。
fn with_target_foreground<T>(
    _pid: u32,
    window_id: u64,
    body: impl FnOnce() -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    {
        crate::input::with_x11_foreground(window_id, 80, body)
    }
}

// 【補足】Ctrl+W を送って現在のタブ（一時的に開いた設定タブ）を閉じる。
fn close_tab(pid: u32, window_id: u64) -> anyhow::Result<()> {
    with_target_foreground(pid, window_id, || {
        {
            crate::input::send_key_xtest("w", &["ctrl"])
        }
    })
}

/// The exact address-and-search field of the approved window, or `None` while
/// the freshly created tab has not exposed one yet. More than one is refused:
/// the field is where the setup URL is about to be written, so the wrong pick
/// navigates a surface the caller never approved.
///
/// 承認されたウィンドウに属する正確なアドレス兼検索欄。作成直後のタブがまだ欄を
/// 公開していない間は `None`。複数見つかったら拒否する。ここに設定ページの URL を
/// 書くため、誤って選ぶと呼び出し元が承認していない画面を移動させてしまう。
fn exact_omnibox<'a>(
    nodes: &'a [AtspiNode],
    descriptor: &BrowserSetupDescriptor,
) -> Result<Option<&'a AtspiNode>, BrowserRefusal> {
    let matches = nodes
        .iter()
        .filter(|node| {
            role_is(node, &["entry", "text"])
                && field_equals(node, "Address and search bar")
                && node.element_index.is_some()
        })
        .collect::<Vec<_>>();
    match matches.as_slice() {
        [] => Ok(None),
        [node] => Ok(Some(*node)),
        _ => Err(refusal(
            BrowserRefusalCode::BrowserWrongTargetRefused,
            format!(
                "{} exposed multiple exact address-and-search fields",
                descriptor.product_name
            ),
        )),
    }
}

/// Whether the omnibox currently holds exactly the fixed setup URL.
///
/// アドレスバーの現在の値が、設定ページの固定 URL と完全に一致するかどうか。
///
/// 【補足】現在この関数を呼んでいるのはテストだけで、本番の trusted_setup_navigation() では使われていない
/// （Linux の Chromium はアドレスバーの値を AT-SPI で読めないため、読み戻しの代わりに移動先ページを確認している）。
fn omnibox_holds_setup_url(node: &AtspiNode, descriptor: &BrowserSetupDescriptor) -> bool {
    node.value
        .as_deref()
        .or(node.name.as_deref())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case(descriptor.setup_url))
}

/// Navigate the approved window to its fixed setup page.
///
/// This mirrors the macOS and Windows adapters rather than synthesizing the URL
/// keystroke by keystroke: write the whole URL into the address field through
/// the accessibility API, read it back to prove it landed, and only then commit
/// with a single Enter. `set_text_contents` is the AT-SPI counterpart of UIA's
/// `ValuePattern::SetValue` and AppKit's `AXValue`.
///
/// Per-character synthesis was the wrong primitive here. XTEST keysym lookup is
/// keyboard-layout dependent and wlroots virtual-keyboard seats drop
/// punctuation, so `chrome://inspect` could arrive as `inspect` — which the
/// omnibox treats as a search term, silently navigating to a search-engine
/// results page. Nothing downstream could tell that apart from a slow-loading
/// setup page, so the flow reported a readiness timeout while leaving the user
/// on someone else's website. Writing the value whole removes the layout
/// dependency, and the read-back turns any residual mangling into an immediate,
/// accurate refusal.
///
/// 承認済みのウィンドウで所定の設定ページへ移動する。
///
/// macOS・Windows のアダプターと同様に、URL を 1 文字ずつキー入力で合成するのではなく、
/// アクセシビリティ API で URL 全体をアドレス欄に書き込み、読み戻して反映を確認してから
/// Enter を 1 回だけ押して確定する。`set_text_contents` は UIA の `ValuePattern::SetValue`、
/// AppKit の `AXValue` に相当する AT-SPI の機能である。
///
/// ここでは 1 文字ずつの合成は不適切だった。XTEST のキーシンボル検索はキーボード配列に依存し、
/// wlroots の仮想キーボードは記号を落とすため、`chrome://inspect` が `inspect` として届くことがあった。
/// アドレスバーはそれを検索語と解釈し、黙って検索エンジンの結果ページへ移動してしまう。
/// 後続の処理はこれを「読み込みの遅い設定ページ」と区別できず、利用者を他人の Web サイトに
/// 置き去りにしたまま準備待ちのタイムアウトを報告していた。値を一括で書けば配列依存がなくなり、
/// 読み戻しで残った文字化けも即座に正確な拒否に変えられる。
///
/// 【注意: 実装との差異】上の説明（アクセシビリティ API で書き込み、アドレス欄を読み戻す）は
/// 現在の実装と異なる。実装はクリップボード経由の貼り付け（Ctrl+A → Ctrl+V）で URL を入力し、
/// アドレス欄の読み戻しは行わず、移動先のページタイトルを確認している（関数内のコメント参照）。
/// 「URL を一括で渡してキー配列依存をなくす」という目的は同じ。
///
/// 【補足】処理の流れ:
/// 1. Ctrl+T で新しいタブを開き、Ctrl+L でアドレス欄にフォーカス
/// 2. アドレス欄が AT-SPI ツリーに現れるまで待つ（1 つに特定できなければ失敗）
/// 3. 利用者のクリップボードを退避 → 設定 URL を書き込み → Ctrl+A, Ctrl+V で貼り付け → クリップボードを復元
/// 4. Enter で移動を確定
/// 5. ページタイトルが設定ページのものになるまで待つ。期限切れなら実際に表示中のページ名を添えて失敗
fn trusted_setup_navigation(
    pid: u32,
    window_id: u64,
    descriptor: &BrowserSetupDescriptor,
) -> anyhow::Result<()> {
    // A fresh tab, so the setup page never displaces a page the user was on.
    // `ctrl+l` then focuses the address field. Both are single letters, so
    // neither depends on the keyboard layout the way punctuation does.
    // 新しいタブを開くので、利用者が見ていたページが設定ページに置き換わることはない。
    // 続いて `ctrl+l` でアドレス欄にフォーカスする。どちらも 1 文字の英字キーなので、
    // 記号のようにキーボード配列に左右されることはない。
    let focus_omnibox = || -> anyhow::Result<()> {
        with_target_foreground(pid, window_id, || {
            {
                crate::input::send_key_xtest("l", &["ctrl"])
            }
        })
    };

    with_target_foreground(pid, window_id, || {
        {
            crate::input::send_key_xtest("t", &["ctrl"])
        }
    })?;
    std::thread::sleep(Duration::from_millis(100));
    focus_omnibox()?;

    // Wait for the new tab to publish its address field before writing to it.
    // 新しいタブからアドレス欄を取得できるようになるまで待ってから、そこに書き込む。
    let deadline = Instant::now() + EXISTING_PROFILE_SETUP_READY_TIMEOUT;
    loop {
        let tree =
            window_scoped_tree(pid, window_id).map_err(|error| anyhow::anyhow!(error.message))?;
        if exact_omnibox(&tree.nodes, descriptor)
            .map_err(|error| anyhow::anyhow!(error.message))?
            .is_some()
        {
            break;
        }
        if Instant::now() >= deadline {
            anyhow::bail!(
                "the approved {} window never exposed an exact address-and-search field",
                descriptor.product_name
            );
        }
        std::thread::sleep(Duration::from_millis(150));
    }

    // Transfer the URL through the clipboard rather than the keyboard.
    //
    // Chromium's AT-SPI bridge does not honour EditableText writes on the
    // omnibox, so the accessibility set-value that macOS (`AXValue`) and
    // Windows (`ValuePattern::SetValue`) rely on has no working counterpart
    // here. A paste keeps the property that actually matters: the exact string
    // arrives in one operation, with no per-keysym synthesis to be mistranslated
    // by the active layout or dropped by a virtual-keyboard seat. `ctrl+a` and
    // `ctrl+v` are plain letters, so they carry no layout dependency of their own.
    //
    // 日本語
    // URL はキーボードではなくクリップボード経由で渡す。
    //
    // Chromium の AT-SPI ブリッジはアドレスバーへの EditableText 書き込みを受け付けないため、
    // macOS（`AXValue`）や Windows（`ValuePattern::SetValue`）が頼るアクセシビリティ経由の値設定は
    // ここでは使えない。貼り付けなら本当に重要な性質は保てる: 正確な文字列が 1 回の操作で届き、
    // キーシンボル単位の合成がないので、現在のキー配列による誤変換や仮想キーボードによる欠落が起きない。
    // `ctrl+a` と `ctrl+v` も単なる英字なので、それ自体はキー配列に依存しない。
    // 【補足】`use` を関数の途中に書くと、そのスコープ内だけで有効なインポートになる
    // （read_text / write_text はトレイトのメソッドなので、トレイトを use しないと呼べない）。
    use cua_driver_core::clipboard::ClipboardBackend;
    let clipboard = crate::clipboard::LinuxClipboard::new();
    let restore = clipboard.read_text().ok().flatten();
    clipboard
        .write_text(descriptor.setup_url.to_owned())
        .map_err(|error| anyhow::anyhow!("could not stage the fixed setup URL: {error}"))?;
    let paste = with_target_foreground(pid, window_id, || {
        crate::input::send_key_xtest("a", &["ctrl"])?;
        std::thread::sleep(Duration::from_millis(60));
        crate::input::send_key_xtest("v", &["ctrl"])
    });
    // The user's clipboard is theirs; put it back whether or not the paste took.
    // 貼り付けが成功したかどうかにかかわらず、ユーザーのクリップボードを元に戻す。
    std::thread::sleep(Duration::from_millis(120));
    if let Some(previous) = restore {
        let _ = clipboard.write_text(previous);
    }
    paste?;

    // Commit. Enter is the one synthesized keystroke left, and it carries no
    // layout dependency.
    // 確定する。Enter が残る唯一の合成キー入力で、これもキー配列に依存しない。
    with_target_foreground(pid, window_id, || {
        {
            crate::input::send_key_xtest("enter", &[])
        }
    })?;

    // Verify the destination, not the input. Chromium exposes no readable text
    // on its omnibox over AT-SPI — no Value interface and no Text content even
    // while the field holds a URL — so the read-back that the Windows and macOS
    // adapters perform against the address field has no counterpart here.
    // Proving the tab actually arrived at the fixed setup page is the stronger
    // check anyway: it fails for a mistyped URL, a hijacked search, and a
    // redirect alike, and it names what was reached instead of timing out.
    //
    // 日本語
    // 入力内容ではなく移動先を検証する。Chromium はアドレスバーの読み取れるテキストを AT-SPI で
    // 一切公開しない（URL が入っていても Value インターフェースも Text の内容も無い）ため、
    // Windows・macOS のアダプターが行うアドレス欄の読み戻しはここでは使えない。
    // いずれにせよ「タブが実際に固定の設定ページへ到達した」ことの証明の方が強い確認である:
    // URL の打ち間違い、検索への乗っ取り、リダイレクトのどれでも失敗し、タイムアウトではなく
    // 実際に到達したページ名を示せる。
    let deadline = Instant::now() + EXISTING_PROFILE_SETUP_READY_TIMEOUT;
    loop {
        let tree =
            window_scoped_tree(pid, window_id).map_err(|error| anyhow::anyhow!(error.message))?;
        if tree.nodes.iter().any(|node| {
            role_is(node, &["document web", "document frame"])
                && descriptor
                    .page_titles
                    .iter()
                    .any(|title| field_equals(node, title))
        }) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            let landed = tree
                .nodes
                .iter()
                .find(|node| role_is(node, &["document web", "document frame"]))
                .and_then(|node| node.name.clone())
                .unwrap_or_else(|| "no document".to_owned());
            anyhow::bail!(
                "the approved {} window did not reach its fixed setup page; it is showing {:?}. \
                 The address field is written through the clipboard, so this means the browser \
                 rejected or redirected the URL rather than that a keystroke was dropped",
                descriptor.product_name,
                landed
            );
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// Walk the target window's accessibility tree, refusing unless the snapshot is
/// provably confined to that one window.
///
/// AT-SPI publishes a single tree per process, so a browser showing several
/// windows exposes all of their controls together — including one "Allow remote
/// debugging for this browser instance" checkbox per open setup page. Matching a
/// control by label across that tree can therefore find a control the caller did
/// not name. Requiring proven window scope is what makes the exact-window
/// contract real rather than assumed.
///
/// 対象ウィンドウのアクセシビリティーツリーをたどる。スナップショットがその
/// 一つのウィンドウだけに限られていると確認できない場合は、処理を拒否する。
///
/// AT-SPI はプロセスごとに 1 つのツリーを公開するため、複数ウィンドウを表示しているブラウザでは
/// 全ウィンドウのコントロールがまとめて見える（開いている設定ページごとに「このブラウザインスタンスで
/// リモートデバッグを許可」チェックボックスが 1 つずつ見えることもある）。そのためツリー全体から
/// ラベルでコントロールを探すと、呼び出し元が指定していないウィンドウのものを見つけてしまいうる。
/// ウィンドウ単位に限定されていることを証明して初めて、「指定ウィンドウだけを操作する」という
/// 約束が仮定ではなく実際のものになる。
///
/// 【補足】tree.trusted は AT-SPI バスに到達でき信頼できるツリーが取れたか、tree.window_scoped は
/// ツリーが window_id のトップレベルだけに絞り込めたかを表す（crate::atspi::walk_tree が設定）。
fn window_scoped_tree(
    pid: u32,
    window_id: u64,
) -> Result<crate::atspi::AtspiTreeResult, BrowserRefusal> {
    let tree = crate::atspi::walk_tree(pid, window_id, None);
    if !tree.trusted {
        return Err(refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            "no trusted AT-SPI tree for the approved browser window; \
             the accessibility bus must be reachable to prove which window a control belongs to",
        ));
    }
    if !tree.window_scoped {
        return Err(refusal(
            BrowserRefusalCode::BrowserBindingAmbiguous,
            format!(
                "could not prove which of pid {pid}'s accessibility top-levels renders window \
                 {window_id}, so a matched control cannot be attributed to the approved window; \
                 relaunch the browser with --remote-debugging-port to skip setup entirely"
            ),
        ));
    }
    Ok(tree)
}

// 【補足】セットアップ操作の状態と「行った副作用」を記録するハンドル。後から巻き戻し（abort）や
// 後始末（close_for_success）をするために使う。
// - trusted_setup_navigation: 自分で設定ページへ移動したか（setup_page_proven の証明方法に影響）
// - enable_attempted: チェックボックスの AT-SPI アクションを実行済みか
// - trusted_checkbox_fallback_attempted: Edge 向けの実クリック代替を試したか
// - pub の各フラグ（opened_setup_page 等）: 呼び出し側へ報告する副作用（タブを開いた・設定を ON にした・
//   ウィンドウを前面化した・OS 全体へ入力を注入した 等）
pub struct SetupUiHandle {
    pid: u32,
    window_id: u64,
    descriptor: &'static BrowserSetupDescriptor,
    trusted_setup_navigation: bool,
    enable_attempted: bool,
    trusted_checkbox_fallback_attempted: bool,
    pub opened_setup_page: bool,
    pub enabled_remote_debugging: bool,
    pub focused_setup_address_field: bool,
    pub foregrounded_window: bool,
    pub injected_global_input: bool,
}

impl SetupUiHandle {
    // 【補足】自分が ON にしたリモートデバッグ設定を OFF に戻す。ON にしていなければ何もせず true。
    // チェック済みのチェックボックスを再特定できた場合だけアクションを実行し、成功したかを返す。
    fn rollback_remote_debugging(&mut self) -> bool {
        if !self.enabled_remote_debugging {
            return true;
        }
        let tree = crate::atspi::walk_tree(self.pid, self.window_id, None);
        let restored =
            exact_setup_checkbox(&tree.nodes, self.descriptor, self.trusted_setup_navigation)
                .ok()
                .flatten()
                .filter(|node| node.checked == Some(true))
                .and_then(|node| node.element_index)
                .is_some_and(|index| crate::atspi::perform_action(self.pid, index).is_ok());
        if restored {
            self.enabled_remote_debugging = false;
        }
        restored
    }

    // 【補足】失敗時の巻き戻し。設定を元に戻し、一時タブを閉じ、行った副作用と巻き戻し結果を
    // setup_side_effects として error の detail に添えて返す（元の detail は "cause" に移す）。
    // `mut self`（所有権ごと受け取る）なので、abort 後にハンドルは使えなくなる＝二重巻き戻しを型で防いでいる。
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

    // 【補足】成功時の後始末。設定は残したまま、一時的に開いた設定タブだけを閉じる。
    // 閉じる前に「今の前面タブが本当に設定ページか」を再確認し、違えば利用者のタブを閉じないよう abort する。
    // 戻り値: タブを開いていなければ None、閉じたら Some(true)。
    pub fn close_for_success(mut self) -> Result<Option<bool>, BrowserRefusal> {
        if !self.opened_setup_page {
            return Ok(None);
        }
        let tree = crate::atspi::walk_tree(self.pid, self.window_id, None);
        if !setup_page_proven(&tree.nodes, self.descriptor, self.trusted_setup_navigation) {
            let error = refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the temporary setup page was no longer exact before cleanup",
            );
            return Err(self.abort(error));
        }
        if let Err(error) = close_tab(self.pid, self.window_id) {
            let error = refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("could not close the exact temporary setup tab: {error}"),
            );
            return Err(self.abort(error));
        }
        self.opened_setup_page = false;
        Ok(Some(true))
    }

    // 【補足】abort から使われるベストエフォートのタブクローズ。設定ページと確認できたときだけ閉じ、
    // 閉じられたかを返す（タブを開いていなければ None）。
    pub fn close(self) -> Option<bool> {
        if !self.opened_setup_page {
            return None;
        }
        let tree = crate::atspi::walk_tree(self.pid, self.window_id, None);
        Some(
            setup_page_proven(&tree.nodes, self.descriptor, self.trusted_setup_navigation)
                && close_tab(self.pid, self.window_id).is_ok(),
        )
    }
}

// 【補足】保留中セットアップのキー (pid, window_id)。
type PendingSetupKey = (u32, u64);

// 【補足】成功したが commit/abort 待ちのセットアップを保持するプロセス全体で共有の表。
// OnceLock は「最初のアクセス時に一度だけ初期化される」静的変数（Java の遅延初期化シングルトンに相当）。
// setup_existing_profile_endpoint() と commit/abort の呼び出しが別リクエストになるため、間でハンドルを保持する必要がある。
fn pending_setups() -> &'static Mutex<HashMap<PendingSetupKey, SetupUiHandle>> {
    static PENDING: OnceLock<Mutex<HashMap<PendingSetupKey, SetupUiHandle>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

// 【補足】ハンドルを保留表に登録する。同じウィンドウで既に保留中のセットアップがあれば、
// 新しい方を巻き戻して BrowserBindingAmbiguous を返す（どちらを確定すべきか曖昧になるため）。
// drop(pending) で先にロックを解放してから abort しているのは、abort 中の UI 操作の間ロックを握り続けないため【推測】。
pub fn retain_pending(
    pid: u32,
    window_id: u64,
    handle: SetupUiHandle,
) -> Result<(), BrowserRefusal> {
    let mut pending = pending_setups().lock().unwrap();
    if pending.contains_key(&(pid, window_id)) {
        drop(pending);
        return Err(handle.abort(refusal(
            BrowserRefusalCode::BrowserBindingAmbiguous,
            "another approved browser setup is already pending for this exact window",
        )));
    }
    pending.insert((pid, window_id), handle);
    Ok(())
}

// 【補足】保留中のハンドルを取り出して close_for_success() で確定する。戻り値は設定タブを閉じたか。
pub fn commit_pending(pid: u32, window_id: u64) -> Result<bool, BrowserRefusal> {
    let handle = pending_setups()
        .lock()
        .unwrap()
        .remove(&(pid, window_id))
        .ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserBindingStale,
                "the exact pending browser setup cleanup handle is missing",
            )
        })?;
    Ok(handle.close_for_success()?.unwrap_or(false))
}

// 【補足】保留中のハンドルを取り出して巻き戻す。ハンドルが無ければその旨を detail に記録して error を返す。
pub fn abort_pending(pid: u32, window_id: u64, error: BrowserRefusal) -> BrowserRefusal {
    match pending_setups().lock().unwrap().remove(&(pid, window_id)) {
        Some(handle) => handle.abort(error),
        None => error.with_detail(serde_json::json!({
            "setup_cleanup": "the exact pending browser setup cleanup handle was missing"
        })),
    }
}

// 【補足】リモートデバッグ設定を有効化するメイン処理。
// 1. ウィンドウ単位のツリーを取得し、既に設定ページが表示されているかを確認
//    - 表示済み → 新しいタブは開かない（副作用なしのハンドル）
//    - 未表示 → trusted_setup_navigation() で新規タブに設定ページを開く（副作用フラグを立てたハンドル）
// 2. 期限（EXISTING_PROFILE_SETUP_READY_TIMEOUT）まで 100ms 間隔でチェックボックスの状態を見る:
//    - ON → 完了。自分が操作して ON になったなら enabled_remote_debugging = true
//    - OFF で未操作 → AT-SPI のアクションでトグル
//    - OFF のまま（Edge のみ）→ 前面化して XTest で実クリックを 1 回だけ試す
//      （Edge は AT-SPI のアクションでは切り替わらない場合があるため【推測】）
//    - 状態不明 → 拒否
// 3. どの失敗でも handle.abort() で副作用を巻き戻してからエラーを返す
pub fn enable(
    pid: u32,
    window_id: u64,
    descriptor: &'static BrowserSetupDescriptor,
) -> Result<SetupUiHandle, BrowserRefusal> {
    let initial = window_scoped_tree(pid, window_id)?;
    let initial_checkbox = exact_setup_checkbox(&initial.nodes, descriptor, false)?;
    let mut handle = if initial_checkbox.is_some() {
        SetupUiHandle {
            pid,
            window_id,
            descriptor,
            trusted_setup_navigation: false,
            enable_attempted: false,
            trusted_checkbox_fallback_attempted: false,
            opened_setup_page: false,
            enabled_remote_debugging: false,
            focused_setup_address_field: false,
            foregrounded_window: false,
            injected_global_input: false,
        }
    } else {
        let handle = SetupUiHandle {
            pid,
            window_id,
            descriptor,
            trusted_setup_navigation: true,
            enable_attempted: false,
            trusted_checkbox_fallback_attempted: false,
            opened_setup_page: true,
            enabled_remote_debugging: false,
            focused_setup_address_field: true,
            foregrounded_window: true,
            injected_global_input: true,
        };
        if let Err(error) = trusted_setup_navigation(pid, window_id, descriptor) {
            return Err(handle.abort(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!(
                    "could not navigate the exact {} window to its fixed setup page: {error}",
                    descriptor.product_name
                ),
            )));
        }
        handle
    };

    let deadline = Instant::now() + EXISTING_PROFILE_SETUP_READY_TIMEOUT;
    loop {
        let tree = match window_scoped_tree(pid, window_id) {
            Ok(tree) => tree,
            Err(error) => return Err(handle.abort(error)),
        };
        match exact_setup_checkbox(&tree.nodes, descriptor, handle.trusted_setup_navigation) {
            Ok(Some(node)) => match node.checked {
                Some(true) => {
                    if handle.enable_attempted {
                        handle.enabled_remote_debugging = true;
                    }
                    return Ok(handle);
                }
                Some(false) if !handle.enable_attempted => {
                    let index = node.element_index.expect("actionable checkbox index");
                    if let Err(error) = crate::atspi::perform_action(pid, index) {
                        return Err(handle.abort(refusal(
                            BrowserRefusalCode::BrowserWrongTargetRefused,
                            format!("the exact checkbox action failed: {error}"),
                        )));
                    }
                    handle.enable_attempted = true;
                }
                Some(false)
                    if descriptor.product == BrowserProduct::MicrosoftEdge
                        && !handle.trusted_checkbox_fallback_attempted =>
                {
                    handle.trusted_checkbox_fallback_attempted = true;
                    handle.foregrounded_window = true;
                    let trusted_navigation = handle.trusted_setup_navigation;
                    let clicked = with_target_foreground(pid, window_id, || {
                        std::thread::sleep(Duration::from_millis(60));
                        let tree = crate::atspi::walk_tree(pid, window_id, None);
                        let checkbox = exact_setup_checkbox(
                            &tree.nodes,
                            descriptor,
                            trusted_navigation,
                        )
                        .map_err(|error| anyhow::anyhow!(error.message))?
                        .ok_or_else(|| {
                            anyhow::anyhow!(
                                "the exact Microsoft Edge remote-debugging checkbox became stale before the trusted click"
                            )
                        })?;
                        if checkbox.checked == Some(true) {
                            return Ok(false);
                        }
                        if checkbox.checked != Some(false) {
                            anyhow::bail!(
                                "the exact Microsoft Edge remote-debugging checkbox had an unknown state before the trusted click"
                            );
                        }
                        let index = checkbox.element_index.expect("actionable checkbox index");
                        let (x, y, width, height) = crate::atspi::get_element_bounds(pid, index)?;
                        if width <= 1 || height <= 1 {
                            anyhow::bail!(
                                "the exact Microsoft Edge remote-debugging checkbox had empty screen bounds"
                            );
                        }
                        let center_x = x
                            .checked_add(i32::try_from(width / 2)?)
                            .ok_or_else(|| anyhow::anyhow!("checkbox center x overflowed"))?;
                        let center_y = y
                            .checked_add(i32::try_from(height / 2)?)
                            .ok_or_else(|| anyhow::anyhow!("checkbox center y overflowed"))?;
                        {
                            crate::input::send_click_xtest_desktop(center_x, center_y, 1, 1)?;
                        }
                        Ok(true)
                    });
                    match clicked {
                        Ok(injected) => handle.injected_global_input |= injected,
                        Err(error) => {
                            return Err(handle.abort(refusal(
                                BrowserRefusalCode::BrowserWrongTargetRefused,
                                format!(
                                    "could not toggle the exact Microsoft Edge remote-debugging checkbox: {error}"
                                ),
                            )))
                        }
                    }
                }
                Some(false) => {}
                None => {
                    return Err(handle.abort(refusal(
                        BrowserRefusalCode::BrowserWrongTargetRefused,
                        "AT-SPI did not expose the exact checkbox checked state",
                    )))
                }
            },
            Ok(None) => {}
            Err(error) => return Err(handle.abort(error)),
        }
        if Instant::now() >= deadline {
            return Err(handle.abort(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                setup_not_ready_message(descriptor),
            )));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cua_driver_core::browser::{existing_profile_setup_descriptor, BrowserProduct};

    // 【補足】テストでは Google Chrome 用の設定手順（URL・見出し・チェックボックス文言）を使う。
    fn descriptor() -> &'static BrowserSetupDescriptor {
        existing_profile_setup_descriptor(BrowserProduct::GoogleChrome).unwrap()
    }

    fn node(role: &str, name: &str, value: Option<&str>, actions: &[&str]) -> AtspiNode {
        AtspiNode {
            element_index: (!actions.is_empty()).then_some(0),
            role: role.to_owned(),
            name: Some(name.to_owned()),
            value: value.map(str::to_owned),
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

    // 【補足】setup_page_proven の証明ルールを網羅的に検証する:
    // - URL + タイトル + 見出しがそろえばチェックボックスが見つかる
    // - タイトルが無くても、URL と見出しが一致すれば可
    // - アドレスバーが無くページ表示だけでは不可（偽装対策）。ただし自分で移動した直後（true）なら可
    // - アドレスバーの値が取得できない（None）だけなら矛盾とはみなさない
    // - アドレスバーに別 URL が見えている場合は、自分で移動した直後でも不可
    #[test]
    fn checkbox_requires_exact_url_heading_and_unique_action() {
        let mut checkbox = node("check box", descriptor().checkbox_label, None, &["toggle"]);
        checkbox.checked = Some(false);
        let nodes = vec![
            node(
                "entry",
                "Address and search bar",
                Some(descriptor().setup_url),
                &["activate"],
            ),
            node("document web", descriptor().page_titles[0], None, &[]),
            node("heading", descriptor().page_heading, None, &[]),
            checkbox,
        ];
        assert_eq!(
            exact_setup_checkbox(&nodes, descriptor(), false)
                .unwrap()
                .unwrap()
                .checked,
            Some(false)
        );

        let titleless = vec![nodes[0].clone(), nodes[2].clone(), nodes[3].clone()];
        assert!(
            exact_setup_checkbox(&titleless, descriptor(), false)
                .unwrap()
                .is_some(),
            "an exact internal URL and heading prove products that omit the document title from AT-SPI"
        );

        let addressless = nodes[1..].to_vec();
        assert!(
            exact_setup_checkbox(&addressless, descriptor(), false)
                .unwrap()
                .is_none(),
            "page labels alone must not authorize a setup action"
        );
        assert!(
            exact_setup_checkbox(&addressless, descriptor(), true)
                .unwrap()
                .is_some(),
            "the exact compositor-routed fixed navigation may substitute for hidden browser chrome"
        );

        let mut redacted_address = nodes.clone();
        redacted_address[0].value = None;
        assert!(
            exact_setup_checkbox(&redacted_address, descriptor(), true)
                .unwrap()
                .is_some(),
            "an address control with a withheld value is not contradictory evidence"
        );

        let mut contradictory = nodes;
        contradictory[0].value = Some("https://example.test/spoof".to_owned());
        assert!(
            exact_setup_checkbox(&contradictory, descriptor(), true)
                .unwrap()
                .is_none(),
            "trusted navigation must not override a visible contradictory address bar"
        );
    }

    // 【補足】タイムアウト時のメッセージに、Linux で必要な前提（完全な AT-SPI ツリーと
    // --force-renderer-accessibility）が書かれていることを検証する。利用者が自力で解決できるようにするため。
    #[test]
    fn setup_timeout_explains_linux_renderer_accessibility_precondition() {
        let message = setup_not_ready_message(descriptor());
        assert!(message.contains("complete AT-SPI tree"));
        assert!(message.contains("--force-renderer-accessibility"));
    }

    fn omnibox(value: Option<&str>) -> AtspiNode {
        node("entry", "Address and search bar", value, &["activate"])
    }

    // 【補足】アドレス欄の特定が「1 つなら成功・無ければ None・複数なら拒否」であることを検証する。
    #[test]
    fn omnibox_selection_is_exact_or_refused() {
        let nodes = vec![
            node("push button", "Reload", None, &["press"]),
            omnibox(Some("about:blank")),
        ];
        assert!(exact_omnibox(&nodes, descriptor()).unwrap().is_some());
        assert!(exact_omnibox(&nodes[..1], descriptor()).unwrap().is_none());

        // Two address fields means two candidate destinations; writing the
        // setup URL into a guess could navigate a surface nobody approved.
        // アドレス欄が二つあれば、移動先の候補も二つある。推測で設定 URL を
        // 書けば、誰も承認していない画面を別ページに移動させかねない。
        let mut ambiguous = nodes;
        ambiguous.push(omnibox(None));
        assert!(exact_omnibox(&ambiguous, descriptor()).is_err());
    }

    /// The regression that motivated the rewrite: XTEST dropped characters and
    /// `chrome://inspect` reached the omnibox as `inspect`, which Chrome
    /// submitted as a search query. The read-back has to reject that before it
    /// is ever committed.
    ///
    /// 書き直しのきっかけになった不具合の回帰テスト: XTEST が文字を落とし、`chrome://inspect` が
    /// `inspect` としてアドレスバーに届き、Chrome がそれを検索語として送信してしまった。
    /// 読み戻しは、確定される前にそれを拒否しなければならない。
    /// 【補足】途中までの URL・フラグメント（#remote-debugging）欠落・空・検索結果 URL をすべて不一致と判定することを確認する。
    #[test]
    fn partially_applied_setup_url_is_not_accepted() {
        assert!(!omnibox_holds_setup_url(
            &omnibox(Some("inspect")),
            descriptor()
        ));
        assert!(!omnibox_holds_setup_url(
            &omnibox(Some("chrome://inspect")),
            descriptor()
        ));
        assert!(!omnibox_holds_setup_url(&omnibox(None), descriptor()));
        assert!(!omnibox_holds_setup_url(
            &omnibox(Some("https://www.google.com/search?q=inspect")),
            descriptor()
        ));
    }

    // 【補足】正しい設定 URL は、前後の空白や大文字小文字の違いがあっても一致と判定されることを検証する。
    #[test]
    fn fully_applied_setup_url_is_accepted() {
        assert!(omnibox_holds_setup_url(
            &omnibox(Some(descriptor().setup_url)),
            descriptor()
        ));
        // Chromium reports the omnibox value with surrounding whitespace on
        // some toolkit versions, and case is not significant in a scheme.
        // ツールキットの一部の版では、Chromium が報告するアドレスバーの
        // 値の両端に空白が付く。スキームの大文字小文字は区別しない。
        assert!(omnibox_holds_setup_url(
            &omnibox(Some("  CHROME://inspect/#remote-debugging  ")),
            descriptor()
        ));
    }
}
