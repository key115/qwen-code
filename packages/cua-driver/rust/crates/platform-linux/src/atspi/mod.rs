//! AT-SPI accessibility tree walking for Linux.
//!
//! AT-SPI2 is exposed over D-Bus. We talk to it natively in Rust via the
//! `atspi` crate (zbus) — no Python, `pyatspi`, or GObject-introspection
//! typelibs are required at runtime. The async zbus calls run on a shared
//! background Tokio runtime; the public functions stay synchronous because
//! callers invoke them inside `tokio::task::spawn_blocking`.
//!
//! When the AT-SPI bus is unavailable (or the app exposes no a11y tree) we
//! fall back to a minimal X11 property tree (window title + role) via x11rb.
//!
//! Linux の AT-SPI アクセシビリティツリーを走査する。
//!
//! AT-SPI2 は D-Bus で公開されている。Rust から `atspi` クレート（zbus）で直接通信する
//! ため、実行時に Python、`pyatspi`、GObject introspection の typelib は不要。
//! 非同期の zbus 呼び出しは共有のバックグラウンド Tokio ランタイムで動かす。
//! 呼び出し元が `tokio::task::spawn_blocking` 内で使う公開関数は同期のままにする。
//!
//! AT-SPI バスが利用できない場合や、アプリがアクセシビリティツリーを公開していない場合は、
//! x11rb でウィンドウタイトルとロールからなる最小限の X11 プロパティツリーを構築する。

// 【補足】このファイルの役割: Linux 版 CUA ドライバーの「アクセシビリティツリー」窓口モジュール。
// - データ型（AtspiNode / AtspiIdentity / AtspiTreeResult）を定義する。
// - 実処理は native.rs（D-Bus 経由の AT-SPI 呼び出し）に委譲し、ここは薄い同期ラッパー群を公開する。
// - 主な呼び出し元: tools/impl_.rs（get_window_state・click・type_text などのツール実装）、
//   browser_setup_ui.rs（ブラウザーの初回設定・同意画面の検出）。
// - サブモジュール: cache（要素キャッシュ）、projection（モデル向けにツリーを圧縮）、
//   revision（前回スナップショットとの差分表示）。
// AT-SPI はスクリーンリーダー等が使う Linux 標準のアクセシビリティ API で、AI エージェントは
// これで画面上のボタンや入力欄を「テキストのツリー」として読み、要素番号で操作する。
use anyhow::Result;

pub mod cache;
pub mod native;
pub(crate) mod projection;
pub mod revision;
pub use cache::ElementCache;
pub use native::ensure_listener_active;

// 【補足】AT-SPI 要素を一意に指す識別子。D-Bus 上の接続名（unique_owner, 例 ":1.2"）と
// オブジェクトパスの組で、同じ番号でもツリーが変わって別要素を指していないかの確認に使う
// （`*_exact` 系関数がこれを受け取る）。`#[derive(...)]` は Java でいう equals/hashCode/toString 等の自動生成。
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct AtspiIdentity {
    pub unique_owner: String,
    pub object_path: String,
}

// 【補足】ツリー中の 1 要素。走査順（深さ優先の前順）に Vec へ平らに並べ、`depth` で階層を表す。
// - element_index: モデルが操作に使う番号。操作できない要素は None（表示のみ）。
// - role: "push button" などの AT-SPI ロール名。name/value/description は表示ラベルの候補。
// - `Option<T>` は Java の Optional に相当し、「バックエンドが値を返さなかった」と「false」を区別できる。
#[derive(Clone, Debug, Default)]
pub struct AtspiNode {
    pub element_index: Option<usize>,
    pub role: String,
    pub name: Option<String>,
    pub value: Option<String>,
    /// Checked state when the accessibility backend exposes one for a toggle.
    ///
    /// アクセシビリティバックエンドがトグルについて取得できたチェック状態。
    pub checked: Option<bool>,
    /// Enabled state when the accessibility backend returned a state set.
    ///
    /// アクセシビリティバックエンドが状態の集合を返したときの、有効・無効の状態。
    pub enabled: Option<bool>,
    /// Toggle/selection state for selectable controls.
    ///
    /// 選択可能なコントロールのトグル状態・選択状態。
    pub selected: Option<bool>,
    pub focused: Option<bool>,
    pub description: Option<String>,
    pub actions: Vec<String>,
    /// For AT-SPI: element_key = element_index as u64.
    /// For X11 fallback: element_key = xid.
    ///
    /// AT-SPI では element_key に element_index を u64 に
    /// した値を使い、X11 の代替経路では xid を使う。
    pub element_key: u64,
    /// Depth in the markdown tree (0 = top-level window child).
    /// Defaults to 0 when not tracked (e.g. X11 fallback path).
    ///
    /// Markdown ツリー上の深さ。0 はトップレベルウィンドウの子を
    /// 表す。X11 の代替経路など深さを記録しない場合も 0 になる。
    pub depth: usize,
    /// `element_index` of the nearest actionable ancestor, if any.
    /// Mirrors what the markdown indent shows.
    ///
    /// 操作できる祖先のうち最も近い要素の `element_index`。該当する
    /// 祖先があれば設定し、Markdown の字下げが示す階層に対応する。
    pub parent_element_index: Option<usize>,
    /// True when the native AT-SPI walker observed this node below renderer
    /// web content. Browser-owned consent UI must never match such nodes.
    ///
    /// ネイティブの AT-SPI 走査でレンダラーの Web コンテンツ配下と確認したノードなら
    /// 真。ブラウザー自身が所有する同意 UI としてそのノードに一致してはならない。
    pub in_web_content: bool,
    pub identity: Option<AtspiIdentity>,
}

// 【補足】ツリーをどの経路で取得したか。Atspi が本来の経路、X11 はウィンドウ情報だけの代替経路。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AtspiBackend {
    Atspi,
    X11,
}

// 【補足】ツリー走査の結果一式。
// - tree_markdown: モデルに見せる Markdown 形式のツリー（query 指定時は絞り込み済み）。
// - nodes: 構造化された要素一覧。bounds: (element_index, x, y, 幅, 高さ) の矩形一覧。
// - complete / truncated / incomplete_notes: 全要素を読めたか、上限で打ち切ったか、その理由。
pub struct AtspiTreeResult {
    pub tree_markdown: String,
    pub nodes: Vec<AtspiNode>,
    pub bounds: Vec<(usize, i32, i32, u32, u32)>,
    /// True only for a native AT-SPI walk. The X11 property fallback is a
    /// partial discovery aid and must not prove verification predicates.
    ///
    /// ネイティブの AT-SPI 走査の場合だけ真。X11 プロパティへのフォールバックは
    /// 対象探しを補う部分情報であり、検証条件を満たした証拠には使わない。
    pub trusted: bool,
    /// Machine-readable reason when a native walk failed in a way that is more
    /// specific than ordinary AT-SPI unavailability.
    ///
    /// ネイティブ走査の失敗について、一般的な AT-SPI
    /// 利用不能より具体的な理由がある場合の機械可読な値。
    pub degraded_reason: Option<String>,
    /// True when a caller-supplied `xid` was proven to correspond to exactly one
    /// of the application's top-levels, so these nodes are that window's and no
    /// other's. AT-SPI publishes one tree per process, so an application-scoped
    /// snapshot of a multi-window app carries every window's controls; callers
    /// that act on behalf of an exact native window must require this.
    ///
    /// 呼び出し元の `xid` が、アプリのトップレベルウィンドウのちょうど1つに対応すると
    /// 証明できたときに真。その場合のノードはこのウィンドウだけに属する。AT-SPI はプロセスごと
    /// に1つのツリーを公開するため、複数ウィンドウを持つアプリ全体のスナップショットには
    /// 全ウィンドウのコントロールが入る。特定のネイティブウィンドウへの操作では、この条件が必須。
    pub window_scoped: bool,
    pub backend: AtspiBackend,
    pub complete: bool,
    pub truncated: bool,
    pub incomplete_notes: Vec<String>,
}

impl AtspiTreeResult {
    // 【補足】「このウィンドウについて読める範囲はすべて読んだ」と見なせるか。
    // window_scoped が必須で、そのうえで complete か、または打ち切り理由がすべて
    // 「意図的な上限・省略」（要素数・深さ上限、管理された子孫や隠れメニューの省略）である場合に真。
    // 通信失敗など想定外の理由で欠けた読み取りは完全扱いにしない。
    pub fn read_complete(&self) -> bool {
        self.window_scoped
            && (self.complete
                || (self.truncated
                    && !self.incomplete_notes.is_empty()
                    && self.incomplete_notes.iter().all(|note| {
                        matches!(
                            note.as_str(),
                            "max_elements_reached"
                                | "max_depth_reached"
                                | "managed_descendants_omitted"
                                | "hidden_menu_subtrees_omitted"
                        )
                    })))
    }
}

/// Walk the AT-SPI tree for a window identified by (pid, xid).
/// Falls back to a minimal X11 property tree if AT-SPI is unavailable.
///
/// (pid, xid) で特定したウィンドウの AT-SPI ツリーを走査する。AT-SPI が
/// 利用できないときは、X11 プロパティから最小限のツリーを構築する。
///
/// 【補足】browser_setup_ui.rs などから上限なし（既定値）で呼ばれる簡易版。
pub fn walk_tree(pid: u32, xid: u64, query: Option<&str>) -> AtspiTreeResult {
    walk_tree_bounded(pid, xid, query, None, None)
}

/// Walk the AT-SPI tree with caller-supplied caps. `None` for either cap
/// means "use the walker's built-in default" (5 000 nodes; unlimited depth).
/// Issue #22865: caps protect against Electron / large web apps that
/// produce 10k+ element trees and blow context windows.
///
/// 呼び出し元が指定した上限で AT-SPI ツリーを走査する。それぞれの上限が `None` なら
/// 組み込みの既定値（5,000 ノード、深さは無制限）を使う。issue #22865。Electron や
/// 大規模 Web アプリが1万要素を超えるツリーを返してコンテキストに収まらなくなるのを防ぐ。
pub fn walk_tree_bounded(
    pid: u32,
    xid: u64,
    query: Option<&str>,
    max_elements: Option<usize>,
    max_depth: Option<usize>,
) -> AtspiTreeResult {
    walk_tree_bounded_with_timeout(pid, xid, query, max_elements, max_depth, native::OP_TIMEOUT)
}

// 【補足】走査の本体。処理の流れ:
// 1. native 走査を、起動直後のルートだけのツリー対策の再試行付きで実行する。
// 2. 成功して Markdown が空でなければ、query があれば filter_tree で絞り込み、trusted=true で返す。
//    complete は window_scoped のときだけ真にする（アプリ全体のツリーでは特定ウィンドウを読み切ったと言えない）。
// 3. 失敗・空なら X11 プロパティの最小ツリーに切り替え、失敗理由を degraded_reason に残す。
// tools/impl_.rs の get_window_state 相当処理から、タイムアウト付きで呼ばれる。
pub fn walk_tree_bounded_with_timeout(
    pid: u32,
    xid: u64,
    query: Option<&str>,
    max_elements: Option<usize>,
    max_depth: Option<usize>,
    timeout: std::time::Duration,
) -> AtspiTreeResult {
    let mut native_failure = None;
    match walk_with_cold_start_retries(timeout, |remaining| {
        native::walk_tree_bounded_with_timeout(pid, xid, max_elements, max_depth, remaining)
    }) {
        Ok(Some(walked)) if !walked.markdown.is_empty() => {
            let md = if let Some(q) = query {
                filter_tree(&walked.markdown, q)
            } else {
                walked.markdown
            };
            return AtspiTreeResult {
                tree_markdown: md,
                nodes: walked.nodes,
                bounds: walked.bounds,
                trusted: true,
                degraded_reason: None,
                window_scoped: walked.window_scoped,
                backend: AtspiBackend::Atspi,
                complete: walked.complete && walked.window_scoped,
                truncated: walked.truncated,
                incomplete_notes: walked.incomplete_notes,
            };
        }
        Ok(_) => {}
        Err(error) => native_failure = Some(error.to_string()),
    }

    // Fallback: X11 window properties as minimal tree.
    // 代替経路として X11 のウィンドウプロパティから最小限のツリーを作る。
    let mut fallback = walk_via_x11_properties(xid, query);
    fallback.degraded_reason = native_failure.map(|error| format!("atspi_walk_failed: {error}"));
    fallback
}

// 【補足】起動直後（cold start）のアプリ向けの再試行。`impl FnMut(...)` は「状態を変更してよい
// クロージャ（ラムダ）を受け取る」というジェネリクス引数で、テストでは呼び出し回数を数えるモックを渡す。
// 全試行で 1 つの締め切り（deadline）を共有し、各試行には残り時間だけを渡すので、
// 再試行しても合計時間は timeout を超えない。最大 4 回、間隔 150ms。
// 戻り値は `Result<Option<...>>`: Err=通信失敗、Ok(None)=AT-SPI ツリーなし、Ok(Some)=走査結果。
// `?` 演算子は Err を即座に呼び出し元へ返す（Java の throws 伝播に近い）。
fn walk_with_cold_start_retries(
    timeout: std::time::Duration,
    mut walk: impl FnMut(std::time::Duration) -> Result<Option<native::WalkedTree>>,
) -> Result<Option<native::WalkedTree>> {
    const MAX_ATTEMPTS: usize = 4;
    const BACKOFF: std::time::Duration = std::time::Duration::from_millis(150);
    let deadline = std::time::Instant::now() + timeout;
    for attempt in 0..MAX_ATTEMPTS {
        let result = walk(deadline.saturating_duration_since(std::time::Instant::now()))?;
        // Qt/GTK can register a complete but root-only tree on cold launch.
        // Retry only that lazy-registration case, sharing the snapshot budget.
        // Incomplete reads must reach the caller, not multiply its own retries.
        // Qt や GTK は起動直後に、完全ではあるがルートしかないツリーを登録する
        // ことがある。この遅延登録の場合だけスナップショットの処理時間枠を共有して
        // 再試行する。不完全な読み取りは呼び出し元に伝え、再試行を重ねて増やさない。
        let retry = result.as_ref().is_some_and(|walked| {
            walked.complete && (walked.nodes.len() <= 1 || walked.markdown.is_empty())
        });
        if !retry
            || attempt == MAX_ATTEMPTS - 1
            || deadline.saturating_duration_since(std::time::Instant::now()) <= BACKOFF
        {
            return Ok(result);
        }
        std::thread::sleep(BACKOFF);
        if std::time::Instant::now() >= deadline {
            return Ok(result);
        }
    }
    // 【補足】ループ内で必ず return するので到達しない（コンパイラーに伝えるための記述）。
    unreachable!()
}

/// Perform the first advertised action on element `idx` within pid's app tree.
/// Returns `Ok((action_name, suspected_noop))` on success — `suspected_noop`
/// is true when the actuated node looked like a silent no-op (a passive
/// display role, or no advertised action), so the caller can surface
/// `effect: "suspected_noop"`.
///
/// 指定 PID のアプリツリー内の要素 `idx` で、公示された最初のアクションを
/// 実行する。成功時は `Ok((action_name, suspected_noop))` を返す。操作した
/// ノードが表示専用のロールである場合など、実際には何も起こらなかったと
/// 疑われる場合や、アクションが公示されていなかった場合は `suspected_noop` が
/// 真になる。呼び出し元は `effect: "suspected_noop"` として伝えられる。
///
/// 【補足】以下の `xxx` / `xxx_exact` の組は、identity（AtspiIdentity）で対象要素を照合するかどうかだけが違う。
/// `_exact` は「スナップショット取得時と同じ要素か」を確認してから操作するため、ツリーが
/// 変化して番号がずれた場合に別の要素を誤操作しない。実装はすべて native.rs にある。
pub fn perform_action(pid: u32, idx: usize) -> Result<(String, bool)> {
    native::perform_action(pid, idx, None)
}

pub fn perform_action_exact(
    pid: u32,
    idx: usize,
    identity: AtspiIdentity,
) -> Result<(String, bool)> {
    native::perform_action(pid, idx, Some(identity))
}

// 【補足】既定（主）アクション以外の、名前で指定したアクション（例: 展開、メニュー表示）を実行する。
// 誤操作を避けるため identity 必須。
pub fn perform_secondary_action(
    pid: u32,
    idx: usize,
    identity: AtspiIdentity,
    action: &str,
) -> Result<String> {
    native::perform_secondary_action(pid, idx, identity, action)
}

/// Give an indexed AT-SPI element keyboard focus without activating its window.
///
/// 要素のウィンドウをアクティブにせず、添字で
/// 指定した AT-SPI 要素にキーボードフォーカスを与える。
pub fn focus_element(pid: u32, idx: usize) -> Result<bool> {
    native::focus_element(pid, idx, None)
}

pub fn focus_element_exact(pid: u32, idx: usize, identity: AtspiIdentity) -> Result<bool> {
    native::focus_element(pid, idx, Some(identity))
}

// 【補足】要素を指定方向（direction）に amount 分スクロールする。
pub fn scroll_element(pid: u32, idx: usize, direction: &str, amount: usize) -> Result<()> {
    native::scroll_element(pid, idx, None, direction, amount)
}

pub fn scroll_element_exact(
    pid: u32,
    idx: usize,
    identity: AtspiIdentity,
    direction: &str,
    amount: usize,
) -> Result<()> {
    native::scroll_element(pid, idx, Some(identity), direction, amount)
}

/// Resolve a window-local pixel to the actionable AT-SPI element at that point
/// and perform its primary action — the no-focus-steal way to land a *pixel*
/// click on toolkits (GTK) that drop synthetic X11 pointer events. Returns
/// `Ok(Some(action))` when an element was actuated, `Ok(None)` when no
/// actionable element covers the point (caller falls back to the X11 path).
///
/// ウィンドウ相対のピクセル位置にある操作可能な AT-SPI 要素を特定し、主なアクションを
/// 実行する。合成した X11 ポインターイベントが届かない GTK などでも、フォーカスを
/// 奪わず**位置指定のクリック**を実行できる。要素が動作すれば `Ok(Some(action))`、その位置に
/// 操作可能な要素がなければ `Ok(None)` を返して、呼び出し元が X11 経路を試せるようにする。
pub fn perform_action_at_point(pid: u32, win_x: i32, win_y: i32) -> Result<Option<String>> {
    native::perform_action_at_point(pid, win_x, win_y)
}

/// Resolve a *screen* pixel to the indexable element whose reconstructed screen
/// frame covers it and fire its primary action by `element_index` — the
/// vision/pixel click using AT-SPI rather than pointer injection on GTK4
/// generally (no `CoordType::Screen`, which reports (0,0)). See
/// [`native::perform_action_at_screen_point`].
///
/// **画面の**ピクセルを、再構成した画面上の枠がその点を含む要素に対応付け、
/// その `element_index` で主なアクションを実行する。GTK4 では通常、ポインターイベントの
/// 送信より AT-SPI を使って画像上の位置をクリックする。`CoordType::Screen` は (0,0) を
/// 返すので使わない。[`native::perform_action_at_screen_point`] を参照。
pub fn perform_action_at_screen_point(
    pid: u32,
    xid: u64,
    screen_x: i32,
    screen_y: i32,
) -> Result<Option<String>> {
    native::perform_action_at_screen_point(pid, xid, screen_x, screen_y)
}

/// Try to type text into any editable field in the window via AT-SPI EditableText.
/// This works for unfocused windows if the toolkit exposes EditableText (Qt6, some GTK).
/// For Qt5, which doesn't expose widgets when unfocused, this will return Err.
/// Returns Ok if an editable was found and text was set, Err otherwise.
///
/// ウィンドウ内の編集可能なフィールドに AT-SPI EditableText で文字を入力する。
/// Qt6 や一部の GTK のように、フォーカスがなくてもツールキットが EditableText を
/// 公開すれば動作する。非フォーカス時にウィジェットを公開しない Qt5 では Err。
/// 編集可能な要素が見つかって値を設定できれば Ok、それ以外は Err。
pub fn type_into_editable(pid: u32, text: &str) -> Result<()> {
    native::type_into_editable(pid, text)
}

/// Type into the exact indexed editable from the caller's accessibility snapshot.
///
/// 呼び出し元のアクセシビリティスナップショットから
/// 添字で指定した、該当する編集要素に入力する。
pub fn type_into_editable_at(pid: u32, idx: usize, text: &str) -> Result<()> {
    native::type_into_editable_at(pid, idx, None, text)
}

pub fn type_into_editable_exact(
    pid: u32,
    idx: usize,
    identity: AtspiIdentity,
    text: &str,
) -> Result<()> {
    native::type_into_editable_at(pid, idx, Some(identity), text)
}

/// Set the text value of element `idx` within pid's app tree via AT-SPI.
/// Tries `EditableText.set_text_contents(value)` first, then
/// `Value.set_current_value(float)`.
///
/// AT-SPI を使い、指定 PID のアプリのツリー内で要素 `idx` の
/// テキスト値を設定する。まず `EditableText.set_text_contents(value)` を
/// 試し、次に `Value.set_current_value(float)` を試す。
pub fn set_value(pid: u32, idx: usize, value: &str) -> Result<()> {
    native::set_value(pid, idx, None, value)
}

pub fn set_value_exact(pid: u32, idx: usize, identity: AtspiIdentity, value: &str) -> Result<()> {
    native::set_value(pid, idx, Some(identity), value)
}

/// Insert `text` into a GUI app's editable field via AT-SPI EditableText —
/// focus-free and toolkit-agnostic, unlike X11 key injection which only reaches
/// the *focused* toplevel's focused widget. Targets the focused editable element
/// if the toolkit exposes one, else the first editable element in the tree.
/// Returns Ok(true) if text was inserted, Ok(false) if the app exposes no
/// editable element (so the caller can fall back), Err on an AT-SPI failure.
///
/// AT-SPI EditableText で GUI アプリの編集可能なフィールドに `text` を挿入する。
/// フォーカスのあるトップレベルウィンドウ内のウィジェットにしか届かない X11 の
/// キー入力と異なり、特定のツールキットやウィンドウのフォーカスに依存しない。
/// フォーカスのある編集要素が公開されていればそこに、なければツリーの
/// 先頭の編集可能要素に挿入する。挿入できれば Ok(true)、編集可能要素が
/// なければ Ok(false) として呼び出し元の代替処理を許し、AT-SPI の失敗は Err にする。
pub fn insert_text(pid: u32, text: &str) -> Result<bool> {
    native::insert_text(pid, text)
}

/// Classify what holds keyboard focus so `type_text` can target the focused
/// widget (the thing just clicked) instead of the first editable anywhere:
/// `Some(true)` = focused editable, `Some(false)` = focused non-editable input
/// (spreadsheet cell, terminal, canvas), `None` = nothing focused / unreachable.
///
/// キーボードフォーカスの対象を分類し、`type_text` がツリーの先頭に
/// ある編集要素ではなく、直前にクリックしたウィジェットへ入力できるようにする。
/// `Some(true)` は編集中の要素、`Some(false)` は表計算のセル・端末・キャンバス
/// など編集可能ではない入力先、`None` はフォーカスなし、または参照不能。
pub fn focused_is_editable(pid: u32) -> Result<Option<bool>> {
    native::focused_is_editable(pid)
}

// 【補足】要素の矩形 (x, y, 幅, 高さ) を返す。クリック座標の算出などに使う。
pub fn get_element_bounds(pid: u32, idx: usize) -> Result<(i32, i32, u32, u32)> {
    native::get_element_bounds(pid, idx, None)
}

pub fn get_element_bounds_exact(
    pid: u32,
    idx: usize,
    identity: AtspiIdentity,
) -> Result<(i32, i32, u32, u32)> {
    native::get_element_bounds(pid, idx, Some(identity))
}

// ── Internal helpers ─────────────────────────────────────────────────────────
// ── 内部の補助関数 ──

/// Minimal X11 property-based tree (fallback when AT-SPI is unavailable).
///
/// AT-SPI が利用できないときに使う、X11 プロパティに基づく最小限のツリー。
fn walk_via_x11_properties(xid: u64, query: Option<&str>) -> AtspiTreeResult {
    use x11rb::rust_connection::RustConnection;

    let (conn, _) = match RustConnection::connect(None) {
        Ok(r) => r,
        Err(_) => {
            return AtspiTreeResult {
                tree_markdown: String::new(),
                nodes: vec![],
                bounds: vec![],
                trusted: false,
                degraded_reason: None,
                window_scoped: false,
                backend: AtspiBackend::X11,
                complete: false,
                truncated: false,
                incomplete_notes: vec!["x11_property_fallback".into()],
            }
        }
    };

    // 【補足】X11 のウィンドウ ID は 32 ビットなので u64 から切り詰める。
    let window = xid as u32;

    // Read window title.
    // ウィンドウのタイトルを読む。
    let title = get_x11_title(&conn, window).unwrap_or_default();

    // Read WM_CLASS.
    // WM_CLASS を読む。
    let wm_class = get_x11_wm_class(&conn, window).unwrap_or_default();

    let mut md = String::new();
    let mut nodes = vec![];

    let root_node = AtspiNode {
        element_index: Some(0),
        role: "window".into(),
        name: if title.is_empty() {
            None
        } else {
            Some(title.clone())
        },
        value: None,
        checked: None,
        enabled: None,
        selected: None,
        focused: None,
        description: if wm_class.is_empty() {
            None
        } else {
            Some(wm_class.clone())
        },
        actions: vec!["activate".into()],
        element_key: xid,
        depth: 0,
        parent_element_index: None,
        in_web_content: false,
        identity: None,
    };
    md.push_str(&format!(
        "- [0] window \"{}\" [actions=[activate]]\n",
        title
    ));
    nodes.push(root_node);

    let raw_md = md;
    let tree_markdown = if let Some(q) = query {
        filter_tree(&raw_md, q)
    } else {
        raw_md
    };

    AtspiTreeResult {
        tree_markdown,
        nodes,
        bounds: vec![],
        trusted: false,
        // Built by reading this exact window's X11 properties, so it describes
        // one window by construction — but `trusted: false` still bars it from
        // proving anything a caller acts on.
        // このウィンドウ自身の X11 プロパティから組み立てるので、表すのはこのウィンドウだけである。
        // ただし `trusted: false` のため、呼び出し元の操作判断に使う条件の証明にはならない。
        window_scoped: true,
        degraded_reason: None,
        backend: AtspiBackend::X11,
        complete: false,
        truncated: false,
        incomplete_notes: vec!["x11_property_fallback".into()],
    }
}

// 【補足】1 ノードを差分比較用の 1 行テキストにする。例: `<push button> "Save" focused actions=["menu"]`
// revision.rs が前回スナップショットとの差分判定・表示に使い、projection.rs のテストでも
// 圧縮前後のサイズ比較に使う。ラベルや値は serde_json で JSON 文字列化し、改行や引用符を安全に表す。
// 主アクション（activation_index が選ぶもの）はクリックで実行されるので actions には含めず、
// それ以外の副アクションだけを列挙する。macOS 側にも同名・同形式の関数がある（platform-macos/src/ax/tree.rs）。
pub(crate) fn format_revision_body(node: &AtspiNode) -> String {
    let label = node
        .name
        .as_deref()
        .or(node.value.as_deref())
        .or(node.description.as_deref())
        .unwrap_or_default();
    let mut fields = vec![
        format!("<{}>", node.role),
        serde_json::to_string(label).expect("string labels serialize"),
    ];
    if let Some(value) = node.value.as_deref().filter(|value| *value != label) {
        fields.push(format!(
            "value={}",
            serde_json::to_string(value).expect("string values serialize")
        ));
    }
    if node.enabled == Some(false) {
        fields.push("disabled".into());
    }
    if node.focused == Some(true) {
        fields.push("focused".into());
    }
    if node.selected.or(node.checked) == Some(true) {
        fields.push("selected".into());
    }
    let primary = native::activation_index(&node.role, &node.actions);
    let secondary = node
        .actions
        .iter()
        .enumerate()
        .filter(|(index, action)| Some(*index) != primary && !action.is_empty())
        .map(|(_, action)| action)
        .collect::<Vec<_>>();
    if !secondary.is_empty() {
        fields.push(format!(
            "actions={}",
            serde_json::to_string(&secondary).expect("string actions serialize")
        ));
    }
    if node.in_web_content {
        fields.push("in_web_content=true".into());
    }
    fields.join(" ")
}

// 【補足】ウィンドウタイトルを取得する。UTF-8 の _NET_WM_NAME を優先し、なければ旧来の WM_NAME。
// `.ok()?` は「Result を Option に変換し、None なら即 None を返す」という早期リターンの定型句。
fn get_x11_title(conn: &x11rb::rust_connection::RustConnection, window: u32) -> Option<String> {
    use x11rb::protocol::xproto::*;
    // Try _NET_WM_NAME first.
    // まず _NET_WM_NAME を試す。
    let net_wm_name = conn
        .intern_atom(false, b"_NET_WM_NAME")
        .ok()?
        .reply()
        .ok()?
        .atom;
    let utf8_string = conn
        .intern_atom(false, b"UTF8_STRING")
        .ok()?
        .reply()
        .ok()?
        .atom;
    if let Ok(reply) = conn
        .get_property(false, window, net_wm_name, utf8_string, 0, 1024)
        .ok()?
        .reply()
    {
        if !reply.value.is_empty() {
            return Some(String::from_utf8_lossy(&reply.value).into_owned());
        }
    }
    let reply = conn
        .get_property(false, window, AtomEnum::WM_NAME, AtomEnum::STRING, 0, 1024)
        .ok()?
        .reply()
        .ok()?;
    Some(String::from_utf8_lossy(&reply.value).into_owned())
}

fn get_x11_wm_class(conn: &x11rb::rust_connection::RustConnection, window: u32) -> Option<String> {
    use x11rb::protocol::xproto::*;
    let reply = conn
        .get_property(false, window, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 512)
        .ok()?
        .reply()
        .ok()?;
    let s = String::from_utf8_lossy(&reply.value);
    // WM_CLASS is two NUL-separated strings: instance_name\0class_name\0
    // WM_CLASS は instance_name、class_name の順に並ぶ2つの NUL 終端文字列。
    Some(s.trim_end_matches('\0').replace('\0', "."))
}

// 【補足】Markdown ツリーを query（大文字小文字を無視した部分一致）で絞り込む。
// 一致した行だけでなく、その祖先行も文脈として出力する。字下げ 2 スペース = 深さ 1 とみなし、
// ancestors[d] に各深さの直近の行を保持する。last_emitted で同じ祖先行の重複出力を防ぐ。
// 例: "- window" > "  - panel" > "    - button Save" で query="save" なら 3 行すべてを出力する。
fn filter_tree(markdown: &str, query: &str) -> String {
    let needle = query.to_lowercase();
    let lines: Vec<&str> = markdown.lines().collect();
    let mut ancestors: Vec<&str> = Vec::new();
    let mut last_emitted: Vec<Option<&str>> = Vec::new();
    let mut output: Vec<&str> = Vec::new();

    for line in &lines {
        let depth = line.chars().take_while(|c| *c == ' ').count() / 2;
        while ancestors.len() <= depth {
            ancestors.push("");
            last_emitted.push(None);
        }
        for d in (depth + 1)..ancestors.len() {
            last_emitted[d] = None;
        }
        ancestors[depth] = line;
        if line.to_lowercase().contains(&needle) {
            for d in 0..depth {
                if ancestors[d].is_empty() {
                    continue;
                }
                if last_emitted[d] == Some(ancestors[d]) {
                    continue;
                }
                last_emitted[d] = Some(ancestors[d]);
                output.push(ancestors[d]);
            }
            last_emitted[depth] = Some(line);
            output.push(line);
        }
    }
    if output.is_empty() {
        return String::new();
    }
    let mut r = output.join("\n");
    r.push('\n');
    r
}

// 【補足】walk_with_cold_start_retries の再試行条件のテスト。walk にはクロージャのモックを渡し、
// 呼び出し回数と渡された残り時間（budget）を記録して検証する。
#[cfg(test)]
mod retry_tests {
    use super::*;
    use std::time::Duration;

    // 【補足】count 個のノードを持つ走査結果のテスト用ダミー。complete=false なら不完全理由を付ける。
    fn tree(count: usize, complete: bool) -> native::WalkedTree {
        native::WalkedTree {
            markdown: "root".into(),
            nodes: (0..count)
                .map(|index| AtspiNode {
                    element_index: Some(index),
                    role: "frame".into(),
                    name: None,
                    value: None,
                    checked: None,
                    enabled: None,
                    selected: None,
                    focused: None,
                    description: None,
                    actions: Vec::new(),
                    element_key: index as u64,
                    depth: 0,
                    parent_element_index: None,
                    in_web_content: false,
                    identity: None,
                })
                .collect(),
            bounds: Vec::new(),
            window_scoped: true,
            complete,
            truncated: false,
            incomplete_notes: if complete {
                Vec::new()
            } else {
                vec!["interfaces_unavailable".into()]
            },
        }
    }

    // 【補足】2 ノード以上の完全なツリーや、不完全な読み取りは再試行せず 1 回で返すこと
    // （不完全な読み取りの再試行は呼び出し元の責任で、ここで重ねると待ち時間が膨らむため）。
    #[test]
    fn complete_trees_and_incomplete_reads_return_immediately() {
        for (count, complete) in [(2, true), (0, false), (1, false), (2, false)] {
            let mut calls = 0;
            let result = walk_with_cold_start_retries(native::OP_TIMEOUT, |_| {
                calls += 1;
                Ok(Some(tree(count, complete)))
            })
            .unwrap()
            .unwrap();
            assert_eq!(calls, 1);
            assert_eq!(result.complete, complete);
            assert_eq!(result.nodes.len(), count);
            assert_eq!(
                result.incomplete_notes,
                tree(count, complete).incomplete_notes
            );
        }
    }

    // 【補足】ツリーなし（Ok(None)）や通信エラー（Err）も再試行せず、そのまま返すこと。
    #[test]
    fn unavailable_and_failed_reads_return_immediately() {
        let mut calls = 0;
        assert!(walk_with_cold_start_retries(native::OP_TIMEOUT, |_| {
            calls += 1;
            Ok(None)
        })
        .unwrap()
        .is_none());
        assert_eq!(calls, 1);
        calls = 0;
        let error = walk_with_cold_start_retries(native::OP_TIMEOUT, |_| {
            calls += 1;
            Err(anyhow::anyhow!("transport unavailable"))
        })
        .err()
        .unwrap();
        assert_eq!(calls, 1);
        assert_eq!(error.to_string(), "transport unavailable");
    }

    // 【補足】1 回目はルートだけ、2 回目で 2 ノードになるケース。再試行で回復し、
    // 2 回目に渡す残り時間が 150ms 以上減っている（同じ締め切りを共有している）ことを確認する。
    #[test]
    fn cold_root_can_recover_within_the_same_budget() {
        let mut budgets = Vec::new();
        let result = walk_with_cold_start_retries(native::OP_TIMEOUT, |budget| {
            budgets.push(budget);
            Ok(Some(tree(budgets.len(), true)))
        })
        .unwrap()
        .unwrap();
        assert_eq!(budgets.len(), 2);
        assert!(budgets[0] - budgets[1] >= Duration::from_millis(150));
        assert_eq!(result.nodes.len(), 2);
    }

    // 【補足】ずっとルートだけなら最大 4 回で諦め、最後の結果（ルートのみ）を捨てずに返すこと。
    #[test]
    fn cold_root_is_preserved_after_last_attempt() {
        let mut calls = 0;
        let result = walk_with_cold_start_retries(native::OP_TIMEOUT, |_| {
            calls += 1;
            Ok(Some(tree(1, true)))
        })
        .unwrap()
        .unwrap();
        assert_eq!(calls, 4);
        assert_eq!(result.markdown, "root");
        assert!(result.complete);
    }

    // 【補足】時間枠が 0 なら再試行も待機もせず、1 回目の結果を返すこと。
    #[test]
    fn exhausted_budget_preserves_root_without_another_attempt() {
        let mut calls = 0;
        let result = walk_with_cold_start_retries(Duration::ZERO, |budget| {
            calls += 1;
            assert!(budget.is_zero());
            Ok(Some(tree(1, true)))
        })
        .unwrap()
        .unwrap();
        assert_eq!(calls, 1);
        assert_eq!(result.markdown, "root");
    }
}
