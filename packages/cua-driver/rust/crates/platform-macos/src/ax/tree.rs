//! AX tree walker: produces the treeMarkdown string and element cache.
//!
//! Format (matching packages/cua-driver exactly):
//!   `INDENT- [N] AXRole "Title" [value="..." actions=[...]]`
//!   `INDENT- AXStaticText = "value"`  (non-indexed)
//!
//! Rules (from qwen-cua-driver reference):
//! - An element is addressable (gets an index) when it has ≥1 action name or
//!   exposes a writable AXValue control surface.
//! - Non-actionable leaf nodes with a value are rendered as `AXRole = "value"`.
//! - AXStaticText with no title/value is omitted.
//! - Tree is walked depth-first; element_index is assigned in DFS order.
//!
//! AX ツリーを走査して、treeMarkdown 文字列と要素キャッシュを生成する。
//!
//! packages/cua-driver と表示形式を厳密に揃える。上の1行目が
//! インデックス付き要素、2行目がインデックスなしのテキスト要素の例。
//!
//! qwen-cua-driver 参照実装の規則に従う。
//! アクション名が1つ以上ある要素、または書き込み可能な AXValue を
//! 公開する要素にインデックスを割り当て、操作対象として指定可能にする。
//! 操作できない末端ノードに値があれば `AXRole = "value"` の形式で表示する。
//! タイトルも値もない AXStaticText は省く。
//! 深さ優先でツリーを走査し、訪問した順に element_index を割り当てる。

// 【補足】このファイルの役割: macOS のアクセシビリティ API（AX API）で対象アプリの UI 要素ツリーを
// 深さ優先で辿り、LLM エージェントに見せるテキスト（tree_markdown）と、クリック等の操作に使う
// 要素一覧（nodes。element_index で指定される）を作る。cua-driver の「画面を読む」機能の中核。
// - 主な呼び出し元: tools/get_window_state.rs（walk_tree_with_context）、recording_hooks.rs
//   （walk_tree_for_recording）、tools/page.rs・browser/consent_ui.rs（walk_tree 系）。
// - 関連: window_scope.rs（どのウィンドウを辿るか）、projection.rs（アプリ向けの圧縮表示）、
//   revision.rs（前回との差分）、bindings.rs（AX API の FFI ラッパー）。
// - 出力モードは 2 系統: Legacy（従来の `- [N] AXRole "Title"` 形式）と、app_context=true の
//   アプリ向け形式（projection.rs の format_app_body）。
// - AX 呼び出しは他プロセスへの同期 IPC で、相手が固まると止まるため、タイムアウト・件数・深さ・
//   時間の上限を何重にもかけている。読めなかった情報は complete=false と incomplete_notes で報告する。
use super::bindings::*;
use super::window_scope::{decide_window_scope, TopLevelCandidate, WindowScope};
use core_foundation::base::{CFEqual, CFHash, CFRelease, CFRetain, CFTypeRef};
use std::collections::HashSet;
use std::hash::{Hash, Hasher};
use std::time::{Duration, Instant};

/// Default maximum depth for AX tree walks. Deep menus and complex web views
/// can nest deeply; 25 covers realistic app chrome without exploding on
/// pathological trees (mirrors Swift reference implementation).
///
/// Callers can override per-call via `walk_tree`'s `max_depth` parameter to
/// trade fidelity for context-window budget on AX-heavy apps (Electron,
/// Obsidian, large web apps — issue #22865).
///
/// AX ツリーをたどる深さの既定上限。メニューや複雑な Web ビューは
/// 深く入れ子になるが、Swift 参照実装と同じ上限25なら、通常の
/// アプリの操作部分を網羅しつつ異常に深いツリーでの負荷を抑えられる。
///
/// Electron、Obsidian、大規模な Web アプリなど AX 要素が多いアプリでは、
/// `walk_tree` の引数 `max_depth` で呼び出しごとに上限を調整し、
/// 情報の詳細さとコンテキスト量を加減できる（issue #22865）。
pub const DEFAULT_MAX_DEPTH: usize = 25;

/// Default maximum total nodes visited during a single AX walk. Chromium-family
/// apps (Arc, VS Code, Chrome) can expose thousands of nodes; capping at 2 000
/// keeps the walk bounded while still covering realistic app chrome.
/// When the cap is hit the walk stops early and the partial tree is returned
/// with a warning line appended (mirrors Swift reference implementation).
///
/// Callers can override per-call via `walk_tree`'s `max_elements` parameter
/// (issue #22865).
///
/// 1回の AX 走査で訪問するノード総数の既定上限。Chromium 系アプリ（Arc、
/// VS Code、Chrome）は数千個のノードを公開することがある。2,000個なら
/// 一般的なアプリの操作部分を網羅しつつ、走査量を制限できる。上限に達したら
/// 打ち切り、部分ツリーに警告行を添えて返す。Swift 参照実装と同じ挙動。
///
/// `walk_tree` の `max_elements` 引数で、呼び出しごとに上限を変更できる（issue #22865）。
pub const DEFAULT_MAX_ELEMENTS: usize = 2_000;

/// Bound each native AX request. Tokio cannot cancel a blocked
/// `AXUIElementCopyAttributeValue` after `spawn_blocking` starts, so the native
/// messaging timeout is what keeps an unresponsive app from retaining a worker
/// indefinitely.
///
/// ネイティブの AX リクエストごとに制限時間を設ける。`spawn_blocking` の開始後に
/// `AXUIElementCopyAttributeValue` がブロックすると Tokio からは取り消せない。無応答のアプリが
/// いつまでもワーカーを占有しないよう、AX のメッセージ送信自体にタイムアウトを設定する。
const AX_MESSAGING_TIMEOUT_SECONDS: f32 = 2.0;

// 【補足】明示的な観測（get_window_state）用の時間予算。最初のノードを訪問した時点から 1 秒経つと
// exhausted=true になり、以降のノードは辿らない（それまでの結果は有効なまま返す）。
// started を Option にして初回 admit() 時に開始時刻を入れるのは、準備待ちの時間を予算に含めないため。
#[derive(Default)]
struct ObservationWalkBudget {
    started: Option<Instant>,
    exhausted: bool,
}

impl ObservationWalkBudget {
    fn admit(&mut self) -> bool {
        let started = self.started.get_or_insert_with(Instant::now);
        self.exhausted |= started.elapsed() >= Duration::from_secs(1);
        !self.exhausted
    }
}

// 【補足】要素ごとの AX メッセージタイムアウトを設定する。deadline（記録用の締め切り）があれば
// 残り時間と 2 秒の小さい方（最低 1ms）、無ければ 2 秒。
unsafe fn set_messaging_timeout(element: AXUIElementRef, deadline: Option<Instant>) {
    let timeout = deadline.map_or(AX_MESSAGING_TIMEOUT_SECONDS, |deadline| {
        deadline
            .saturating_duration_since(Instant::now())
            .as_secs_f32()
            .min(AX_MESSAGING_TIMEOUT_SECONDS)
            .max(0.001)
    });
    let _ = AXUIElementSetMessagingTimeout(element, timeout);
}

// 【補足】AX 要素の「同一性」を表す値。中身は AXUIElementRef ポインタだが、
// - 生成時に CFRetain、Clone で CFRetain、Drop で CFRelease して参照カウントを正しく管理する
//   （Java の GC と違い、CoreFoundation は手動の参照カウント）。
// - 等価性（PartialEq）はポインタ値ではなく CFEqual、ハッシュは CFHash で判定する。同じ UI 要素でも
//   問い合わせ方によって別のプロキシポインタが返るため、ポインタ比較では同一要素を見分けられない。
// HashSet の要素や revision.rs の系列での要素対応付け（同じ要素に同じ ID を振る）に使われる。
#[derive(Debug)]
pub struct AXIdentity(usize);

impl AXIdentity {
    pub(super) unsafe fn retained(element: AXUIElementRef) -> Self {
        CFRetain(element as CFTypeRef);
        Self(element as usize)
    }

    pub fn as_ptr(&self) -> usize {
        self.0
    }
}

#[cfg(test)]
mod identity_tests {
    // 【補足】同じアプリに対して別々に作った 2 つの AX プロキシが、AXIdentity としては等しく、
    // ハッシュ値も一致することを検証する（自プロセスを対象にするので外部アプリ不要）。
    use super::AXIdentity;
    use crate::ax::bindings::AXUIElementCreateApplication;
    use core_foundation::base::{CFRelease, CFTypeRef};
    use std::hash::{DefaultHasher, Hash, Hasher};

    #[test]
    fn independently_created_proxies_for_the_same_application_share_identity() {
        unsafe {
            let first = AXUIElementCreateApplication(std::process::id() as i32);
            let second = AXUIElementCreateApplication(std::process::id() as i32);
            assert!(!first.is_null());
            assert!(!second.is_null());

            let first_identity = AXIdentity::retained(first);
            let second_identity = AXIdentity::retained(second);
            CFRelease(first as CFTypeRef);
            CFRelease(second as CFTypeRef);

            assert_eq!(first_identity, second_identity);
            let mut first_hash = DefaultHasher::new();
            first_identity.hash(&mut first_hash);
            let mut second_hash = DefaultHasher::new();
            second_identity.hash(&mut second_hash);
            assert_eq!(first_hash.finish(), second_hash.finish());
        }
    }
}

impl Clone for AXIdentity {
    fn clone(&self) -> Self {
        unsafe { CFRetain(self.0 as CFTypeRef) };
        Self(self.0)
    }
}

impl Drop for AXIdentity {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0 as CFTypeRef) };
    }
}

impl PartialEq for AXIdentity {
    fn eq(&self, other: &Self) -> bool {
        unsafe { CFEqual(self.0 as CFTypeRef, other.0 as CFTypeRef) != 0 }
    }
}

impl Eq for AXIdentity {}

impl Hash for AXIdentity {
    fn hash<H: Hasher>(&self, state: &mut H) {
        unsafe { CFHash(self.0 as CFTypeRef) }.hash(state);
    }
}

/// A single node in the AX tree.
///
/// AX ツリーに含まれる1つのノード。
#[derive(Debug, Clone, Default)]
pub struct AXNode {
    /// 0-based index (Some = actionable, None = non-actionable display-only node)
    ///
    /// 0始まりのインデックス。Some は操作可能、None は操作できない表示専用のノードを表す。
    pub element_index: Option<usize>,
    pub role: String,
    /// AXTitle — shown as `"title"` in the tree line.
    ///
    /// AXTitle。ツリーの各行では `"title"` の形式で表示する。
    pub title: Option<String>,
    /// AXValue — shown as `= "value"` in the tree line.
    ///
    /// AXValue。ツリーの各行では `= "value"` の形式で表示する。
    pub value: Option<String>,
    /// AXDescription — shown as `(description)` in the tree line.
    /// Kept separate from `title` so `_find_calc_button("2")` can find
    /// Calculator buttons where AXTitle="" but AXDescription="2".
    ///
    /// AXDescription。ツリーの各行では `(description)` の形式で表示する。
    /// `title` とは別に保持し、電卓のように AXTitle が空でも AXDescription が
    /// 「2」のボタンを `_find_calc_button("2")` で探せるようにする。
    pub description: Option<String>,
    pub identifier: Option<String>,
    pub rich_text: Option<super::app_text::RichText>,
    pub url: Option<String>,
    pub title_ui_element: Option<AXIdentity>,
    pub selectable: bool,
    pub table_row: bool,
    pub help: Option<String>,
    pub actions: Vec<String>,
    /// The raw AXUIElementRef pointer value, for caching.
    ///
    /// キャッシュに格納する AXUIElementRef の生ポインター値。
    pub element_ptr: usize,
    pub identity: Option<AXIdentity>,
    /// Depth in the rendered markdown tree (matches the indent level used in
    /// `tree_markdown`). Layout containers AXScrollArea/AXGroup collapse so
    /// children share the parent's depth.
    ///
    /// 表示する Markdown ツリーの深さ。`tree_markdown` のインデントに対応する。
    /// レイアウト用の AXScrollArea と AXGroup は省略するため、その子は親と同じ深さになる。
    pub depth: usize,
    /// `element_index` of the nearest actionable ancestor, if any. Walks the
    /// rendered tree (so it skips collapsed layout containers).
    ///
    /// 最も近い操作可能な祖先の `element_index`。該当する祖先がある場合だけ格納する。
    /// 表示ツリーを基準にたどるため、省略されたレイアウト用コンテナは飛ばす。
    pub parent_element_index: Option<usize>,
    /// Screen-coordinate bounding rect `[x, y, width, height]` captured at
    /// walk time. `None` when AX didn't report a usable position+size.
    ///
    /// 走査時に取得した画面座標系の境界矩形 `[x, y, width, height]`。
    /// AX が利用可能な位置とサイズを返さなければ `None`。
    pub frame: Option<[f64; 4]>,
    /// AXValue coerced to a string for ALL CF types (CFNumber → "8",
    /// CFBoolean → "1"/"0", CFString as-is). Kept separate from `value`
    /// (string-only) so tree_markdown and the has_content gate — both of
    /// which read `value` — stay byte-identical; only the structured
    /// `elements` array consumes this.
    ///
    /// すべての CF 型について AXValue を文字列化する。CFNumber なら「8」、
    /// CFBoolean は「1」「0」、CFString はそのまま。従来の文字列専用 `value` と
    /// 分けて保持し、`value` を読む tree_markdown と has_content 判定の出力を
    /// バイト単位で維持する。この値を使うのは構造化された `elements` 配列だけ。
    pub value_state: Option<String>,
    /// AXValueDescription — human-readable value form (e.g. "8 dB").
    ///
    /// AXValueDescription。たとえば「8 dB」のように、人が読みやすい形で表した値。
    pub value_description: Option<String>,
    /// AXMinValue / AXMaxValue for range controls (sliders, steppers).
    ///
    /// スライダーやステッパーなど、値の範囲があるコントロールの AXMinValue と AXMaxValue。
    pub min_value: Option<f64>,
    pub max_value: Option<f64>,
    /// AXEnabled. `None` when the app doesn't report the attribute.
    ///
    /// AXEnabled。アプリがこの属性を返さなければ `None`。
    pub enabled: Option<bool>,
    /// AXSelected. `None` when the app doesn't report the attribute.
    ///
    /// AXSelected。アプリがこの属性を返さなければ `None`。
    pub selected: Option<bool>,
    /// True when this node is an AX web-document root or descends from one.
    /// This trust marker is independent of actionable ancestry because
    /// AXWebArea is commonly non-actionable and therefore has no element index.
    ///
    /// このノードが AX の Web 文書ルートまたはその子孫なら true。
    /// AXWebArea は操作可能でなくインデックスを持たないことが多いため、
    /// 信頼性を示すこの印は、操作可能な祖先があるかどうかとは別に扱う。
    pub in_web_content: bool,
    pub focused: Option<bool>,
    pub focusable_or_selectable: bool,
}

// 【補足】コントロールの状態（値・値の説明・最小/最大・有効・選択）をまとめた一時構造体。
// 読み取りに AX 呼び出しが何回もかかるため、必要なノードでだけ読む（下の関数参照）。
#[derive(Default)]
struct ControlState {
    value_state: Option<String>,
    value_description: Option<String>,
    min_value: Option<f64>,
    max_value: Option<f64>,
    enabled: Option<bool>,
    selected: Option<bool>,
}

// 【補足】is_actionable が true のときだけ read クロージャを実行して状態を読む。表示専用ノードで
// 余計な AX 往復をしないための関門。クロージャで渡すのはテストで呼び出し回数を数えられるようにするため。
fn read_control_state_if_actionable<F>(is_actionable: bool, read: F) -> ControlState
where
    F: FnOnce() -> ControlState,
{
    if is_actionable {
        read()
    } else {
        ControlState::default()
    }
}

// 【補足】アクションが無くても「値の書き込み」で操作できる可能性のある役割の一覧。
// これらに限って AXValue の書き込み可否を問い合わせる（全ノードに問い合わせると遅いため）。
fn role_supports_value_addressing(role: &str) -> bool {
    matches!(
        role,
        "AXTextField"
            | "AXTextArea"
            | "AXComboBox"
            | "AXSlider"
            | "AXStepper"
            | "AXCheckBox"
            | "AXRadioButton"
    )
}

// 【補足】element_index を割り当てる（＝エージェントが操作対象として指定できる）条件。
// アクションがあるか値を書き込めること、かつ明示的に無効（enabled=false）ではないこと。
fn is_addressable(actions_present: bool, value_settable: bool, enabled: Option<bool>) -> bool {
    (actions_present || value_settable) && enabled != Some(false)
}

// 【補足】走査結果。complete と read_complete の違い:
// - read_complete: AX の読み取りがすべて成功したか（上限での打ち切りは問わない）。
// - complete: read_complete かつ打ち切りも無かった（＝ツリー全体を完全に取得できた）。
// revision.rs は read_complete を見て差分の基点にしてよいかを判断し、打ち切り（truncated）は別扱いにする。
pub struct TreeWalkResult {
    pub tree_markdown: String,
    pub nodes: Vec<AXNode>,
    pub complete: bool,
    /// All attempted AX reads succeeded, even if traversal reached a budget.
    ///
    /// 走査が上限に達したかどうかにかかわらず、
    /// 実行した AX の読み取りがすべて成功したことを表す。
    pub read_complete: bool,
    /// Bounded trace naming why `complete` is false (attribute + AX error),
    /// drained from the walk's thread-local recorder. Empty on complete walks.
    ///
    /// `complete` が false になった理由（属性と AX エラー）を、走査のスレッドローカルな記録から
    /// 取り出した、長さに上限のあるトレース。読み取りがすべて成功した場合は空。
    pub incomplete_notes: Vec<String>,
    /// True when the walk was cut short by a node, depth or time budget.
    ///
    /// ノード数、深さ、時間の上限により、走査を途中で打ち切った場合に true。
    pub truncated: bool,
    /// Whether the requested `window_id` actually resolved to an AX surface,
    /// and if not, why. `None` when no `window_id` was requested.
    ///
    /// Issue #2237: without this, an unresolvable id was indistinguishable
    /// from a clean snapshot — callers had no way to tell that the tree they
    /// were handed belonged to a different surface. Any variant other than
    /// [`WindowScope::Matched`] comes with an EMPTY walk, so `nodes` never
    /// describes a window other than the requested one.
    ///
    /// 要求された `window_id` に対応する AX 表現を特定できたか、できなければ
    /// その理由を示す。`window_id` が要求されていないときは `None`。
    ///
    /// issue #2237。これがないと、対象を解決できなかった ID と
    /// 正常なスナップショットの区別が付かず、渡されたツリーが別の UI のものだと
    /// 呼び出し元が判断できなかった。[`WindowScope::Matched`] 以外の状態では
    /// 必ず走査結果を空にし、`nodes` に別のウィンドウの要素が入るのを防ぐ。
    pub window_scope: Option<WindowScope>,
}

/// Walk the AX tree of `pid`, optionally filtered to a specific window.
///
/// `window_id` — when Some, only the AXWindow matching that CGWindowID is
/// walked (plus non-window children like the menu bar). When None, all
/// top-level children are walked.
///
/// Key background-app fix: at the application root we union `AXChildren`
/// and `AXWindows`. macOS only puts windows in `AXChildren` when the app
/// is frontmost; `AXWindows` returns the window list regardless of focus
/// state. Without this union, Safari / any backgrounded app returns an
/// empty tree.
///
/// # Safety
/// Calls macOS AX API. Must be called on a thread that has a CF run loop.
///
/// `pid` の AX ツリーを走査する。特定のウィンドウだけに絞ることもできる。
///
/// `window_id` が Some の場合、CGWindowID が一致する AXWindow と、メニューバーなど
/// ウィンドウ以外の子だけをたどる。None の場合はトップレベルの子をすべてたどる。
///
/// バックグラウンドのアプリを扱うため、アプリケーションルートで `AXChildren`
/// と `AXWindows` を統合する。macOS が `AXChildren` にウィンドウを載せるのはその
/// アプリが最前面にあるときだけだが、`AXWindows` はフォーカス状態にかかわらず一覧を
/// 返す。この統合がなければ Safari などを背面にしたとき、ツリーが空になる。
///
/// macOS の AX API を呼び出すため、CF のランループを持つスレッドで実行すること。
pub fn walk_tree(pid: i32, window_id: Option<u32>, query: Option<&str>) -> TreeWalkResult {
    walk_tree_bounded(
        pid,
        window_id,
        query,
        DEFAULT_MAX_ELEMENTS,
        DEFAULT_MAX_DEPTH,
    )
}

/// Walk the AX tree with caller-supplied caps. See [`walk_tree`] for the
/// common case (defaults apply). `max_elements`/`max_depth` clamp the
/// rendered tree breadth-wise (DFS truncated when the element counter hits
/// the cap) and depth-wise (nodes whose markdown indent would exceed the cap
/// are omitted). Markdown and the `nodes` vec are truncated identically.
///
/// Issue #22865: caps protect against Electron / Obsidian / large web apps
/// that produce 10k+ element trees and blow context windows.
///
/// 呼び出し側が指定した上限で AX ツリーを走査する。既定値でよければ
/// [`walk_tree`] を参照。`max_elements` で訪問数の上限に達した時点で深さ優先の
/// 走査を打ち切り、`max_depth` で Markdown のインデントが指定の深さを
/// 超えるノードを除く。Markdown と `nodes` ベクターは同じ範囲に切り詰める。
///
/// issue #22865。Electron、Obsidian、大規模な Web アプリでは要素数が1万を
/// 超えることがある。走査に上限を設けてコンテキストウィンドウの超過を防ぐ。
pub fn walk_tree_bounded(
    pid: i32,
    window_id: Option<u32>,
    query: Option<&str>,
    max_elements: usize,
    max_depth: usize,
) -> TreeWalkResult {
    walk_tree_with_deadline(
        pid,
        window_id,
        query,
        max_elements,
        max_depth,
        false,
        None,
        None,
        None,
    )
}

// 【補足】走査モード。
// - Legacy: 従来形式（レイアウト用コンテナを省略、文字列は trim）。
// - AppWindow: アプリ向け形式でウィンドウを辿る（メニューバー項目の中は辿らない）。
// - AppMenu: アプリ向け形式で、現在開いているメニューだけを辿る。
#[derive(Clone, Copy, PartialEq, Eq)]
enum WalkMode {
    Legacy,
    AppWindow,
    AppMenu,
}

// 【補足】表示用テキストの正規化。Legacy では前後の空白を除くが、アプリ向けモードでは
// 改行・空白も含めてそのまま保つ（末尾の改行追加などの編集もリビジョン差分で検出できるように）。
fn observation_text(value: Option<&str>, mode: WalkMode) -> String {
    let value = value.unwrap_or_default();
    if mode == WalkMode::Legacy {
        value.trim().to_owned()
    } else {
        value.to_owned()
    }
}

// 【補足】tools/get_window_state.rs から呼ばれる観測用の入口。app_context でアプリ向け形式を選び、
// readiness_deadline まで Chromium の Web コンテンツ準備を待つ。1 秒の観測時間予算付き。
pub(crate) fn walk_tree_with_context(
    pid: i32,
    window_id: Option<u32>,
    query: Option<&str>,
    max_elements: usize,
    max_depth: usize,
    app_context: bool,
    readiness_deadline: Option<Instant>,
) -> TreeWalkResult {
    walk_tree_with_deadline(
        pid,
        window_id,
        query,
        max_elements,
        max_depth,
        app_context,
        readiness_deadline,
        None,
        Some(ObservationWalkBudget::default()),
    )
}

// 【補足】recording_hooks.rs から呼ばれる、操作記録用の入口。budget の時間内で打ち切る
// （記録処理をブロックしすぎないため）。Web コンテンツの準備は待たない。
pub(crate) fn walk_tree_for_recording(
    pid: i32,
    window_id: u32,
    budget: Duration,
) -> TreeWalkResult {
    walk_tree_with_deadline(
        pid,
        Some(window_id),
        None,
        DEFAULT_MAX_ELEMENTS,
        DEFAULT_MAX_DEPTH,
        false,
        None,
        Some(Instant::now() + budget),
        None,
    )
}

// 【補足】すべての walk_tree 系の実体。処理の流れ:
// 1. アプリの AX 要素を作り、Chromium 系なら AX ツリー生成を有効化する（enablement.rs）。
// 2. 'resolve ループ: トップレベル要素（AXChildren ∪ AXWindows）を集め、window_id 指定があれば
//    decide_window_scope で辿る対象を決める。見つからなければ次の順で救済を試みる:
//    a. AXFocusedWindow / AXMainWindow 属性から直接たどる
//    b. ウィンドウに付属するシート（sheets.rs）を探す
//    c. リモートウィンドウ（別プロセスで描画されるパネル等）を ID で探す（1 回だけ）
//    d. アプリ起動直後なら少し待ってループを最初からやり直す（launch.rs の retry_pause）
// 3. アプリ向けモードでメニューが開いていれば、ウィンドウではなくそのメニューだけを辿る。
// 4. 各トップレベル要素から walk_element で深さ優先走査し、nodes と lines を作る。
// 5. AX 参照を解放し、アプリ向けモードなら projection.rs で圧縮・整形し直す。
// 6. query があれば一致行と祖先だけに絞り、打ち切り時は警告文を末尾に付ける。
// 'resolve: loop { ... break 'resolve 値 } はラベル付きループで、break で値を返せる Rust 特有の構文。
fn walk_tree_with_deadline(
    pid: i32,
    window_id: Option<u32>,
    query: Option<&str>,
    max_elements: usize,
    max_depth: usize,
    app_context: bool,
    readiness_deadline: Option<Instant>,
    deadline: Option<Instant>,
    mut observation_budget: Option<ObservationWalkBudget>,
) -> TreeWalkResult {
    let mut nodes: Vec<AXNode> = Vec::new();
    let mut lines: Vec<(usize, String)> = Vec::new(); // (depth, line) （深さと表示行の組）
    let mut index_counter = 0usize;
    // Shared visited-node counter passed into walk_element to enforce the cap.
    // 訪問したノードの総数を walk_element の各呼び出しで共有し、上限を適用する。
    let mut visited_count = 0usize;
    // Set to true only when walk_element actually stops early due to the cap —
    // avoids a false-positive when the tree naturally ends on exactly the cap.
    // walk_element が上限により途中で止まった場合だけ true にする。
    // ツリーがちょうど上限と同じ件数で自然に終わった場合の誤判定を避ける。
    let mut truncated = false;
    let mut complete: bool;
    let mut web_area_seen = false;
    let mut window_scope: Option<WindowScope> = None;
    super::bindings::reset_incomplete_notes();

    unsafe {
        let app_elem = AXUIElementCreateApplication(pid);
        if app_elem.is_null() {
            super::bindings::note_incomplete("AXApplication", "null application element");
            return TreeWalkResult {
                tree_markdown: String::new(),
                nodes,
                read_complete: false,
                complete: false,
                incomplete_notes: super::bindings::take_incomplete_notes(),
                truncated: false,
                // No application AX element at all, so a requested window
                // certainly did not resolve.
                // アプリケーションの AX 要素自体がないので、指定されたウィンドウも解決できていない。
                window_scope: window_id.map(|_| WindowScope::AxUnresolved { ax_window_count: 0 }),
            };
        }
        set_messaging_timeout(app_elem, deadline);

        // Chromium/Electron apps (Arc, VS Code, Electron shells) ship their
        // web-content AX tree OFF and only build it once an assistive client
        // asks for it. Without this, the first walk of such an app returns an
        // empty/title-bar-only tree (#1616). Flip the enablement attribute,
        // then let an explicit AX observation wait within its shared readiness
        // deadline. Recording and action/fact readers never wait for a WebArea.
        // The materialized tree remains subject to the existing traversal caps.
        // Chromium・Electron 系のアプリ（Arc、VS Code、Electron ベースのアプリ）は、
        // 支援技術のクライアントから要求されるまで Web コンテンツの AX ツリーを構築しない。
        // そのままでは初回走査時に空のツリーかタイトルバーだけが返る（#1616）。属性で有効にした
        // あと、明示的な AX 観測の場合に限り、共通の準備期限まで待つ。記録処理、アクション、
        // 状態確認の読み取りでは WebArea を待たない。現れたツリーにも既存の走査上限を適用する。
        let readiness =
            super::enablement::ensure_chromium_ax_enabled(pid, app_elem, readiness_deadline);
        set_messaging_timeout(app_elem, deadline);

        let launch_deadline = super::launch::lookup_deadline(readiness_deadline);
        let mut remote_probe_attempted = false;
        let (mut walk_these, top_level) = 'resolve: loop {
            let attempt_started = Instant::now();
            complete = true;
            super::bindings::reset_incomplete_notes();
            // Union AXChildren + AXWindows — the only way to see background windows.
            // AXChildren omits windows when the app isn't frontmost (AppKit limitation).
            // AXWindows returns the window list regardless of activation state.
            // バックグラウンドのウィンドウも得られるよう AXChildren と AXWindows を
            // 統合する。AppKit の制約上、アプリが最前面でなければ AXChildren はウィンドウを
            // 省く。AXWindows はアプリがアクティブかどうかにかかわらず一覧を返す。
            let from_children = copy_children_with_status(app_elem);
            let from_windows = copy_ax_windows_with_status(app_elem);
            complete &= from_children.complete && from_windows.complete;

            let mut top_level = from_children.elements;
            for w in from_windows.elements {
                // AXChildren and AXWindows can return different proxy pointers for
                // the same native window. CFEqual compares their AX identity;
                // pointer equality alone duplicates the whole subtree and can turn
                // one exact dialog action into a false ambiguity.
                // 同じネイティブウィンドウに対し、AXChildren と AXWindows が異なるプロキシの
                // ポインターを返す場合がある。AX の要素としての同一性を CFEqual で
                // 比較する。ポインター値だけで比べると部分ツリー全体が重複し、
                // 一意に決まるはずのダイアログの操作対象が複数あるように見えてしまう。
                if !top_level
                    .iter()
                    .any(|&e| CFEqual(e as CFTypeRef, w as CFTypeRef) != 0)
                {
                    top_level.push(w);
                } else {
                    // Already present — release the extra retain from copy_ax_windows.
                    // すでに含まれているので、copy_ax_windows が追加で保持した参照を解放する。
                    CFRelease(w as CFTypeRef);
                }
            }

            // Scope: keep non-window children (menu bar) + the target window —
            // but ONLY once the target window has actually been identified. When
            // nothing claims the requested id, `decide_window_scope` reports why
            // and walks nothing; it must never fall back to "everything that isn't
            // a window", which is how issue #2237 returned menu bars as panels.
            // 対象ウィンドウが実際に特定できた場合に限り、そのウィンドウと、
            // メニューバーなどウィンドウ以外の子を残す。要求された ID がどこにも属さない場合
            // は `decide_window_scope` が理由を示し、何も走査しない。「ウィンドウ以外をすべて返す」
            // という処理では、issue #2237 のようにパネルの代わりにメニューバーを返してしまう。
            let walk_these: Vec<AXUIElementRef> = if let Some(wid) = window_id {
                let describe = |child, complete: &mut bool, proven_window_id: Option<u32>| {
                    set_messaging_timeout(child, deadline);
                    let role_read = copy_string_attr_with_status(child, "AXRole");
                    if role_read.complete && role_read.value.is_none() {
                        super::bindings::note_incomplete(
                            "AXRole",
                            "top-level element with no role value",
                        );
                    }
                    *complete &= role_read.complete && role_read.value.is_some();
                    let role = role_read.value.unwrap_or_default();
                    let subrole_read = copy_string_attr_with_status(child, "AXSubrole");
                    *complete &= subrole_read.complete;
                    let identifier_read = copy_string_attr_with_status(child, "AXIdentifier");
                    *complete &= identifier_read.complete;
                    // Match AX window element → CGWindowID via private SPI.
                    // Only windows carry one, so skip the round-trip elsewhere.
                    // 非公開 SPI を使って AX のウィンドウ要素と CGWindowID を対応付ける。
                    // ID を持つのはウィンドウだけなので、それ以外では問い合わせを省く。
                    let ax_window_id = if matches!(role.as_str(), "AXWindow" | "AXSheet") {
                        proven_window_id.or_else(|| ax_get_window_id(child))
                    } else {
                        None
                    };
                    TopLevelCandidate {
                        role,
                        subrole: subrole_read.value,
                        identifier: identifier_read.value,
                        ax_window_id,
                    }
                };
                let mut candidates: Vec<TopLevelCandidate> = top_level
                    .iter()
                    .map(|&child| describe(child, &mut complete, None))
                    .collect();
                let mut decision = decide_window_scope(&candidates, wid, || {
                    crate::windows::resolve_window_owner(pid, wid)
                });
                if matches!(decision.scope, WindowScope::AxUnresolved { .. }) {
                    // AppKit can omit every window from both arrays while these
                    // references still resolve to the requested window.
                    // AppKit では両方の配列から全ウィンドウが省かれていても、
                    // これらの参照から要求されたウィンドウに到達できることがある。
                    for attribute in ["AXFocusedWindow", "AXMainWindow"] {
                        let selection = copy_element_attr_with_status(app_elem, attribute);
                        complete &= selection.complete;
                        let Some(window) = selection.value else {
                            continue;
                        };
                        let mut owner = 0;
                        if AXUIElementGetPid(window, &mut owner) == kAXErrorSuccess
                            && owner == pid
                            && !top_level
                                .iter()
                                .any(|&seen| CFEqual(seen as CFTypeRef, window as CFTypeRef) != 0)
                        {
                            let candidate = describe(window, &mut complete, None);
                            if matches!(candidate.role.as_str(), "AXWindow" | "AXSheet")
                                && candidate.ax_window_id == Some(wid)
                            {
                                top_level.push(window);
                                candidates.push(candidate);
                                continue;
                            }
                        }
                        CFRelease(window as CFTypeRef);
                    }
                    decision = decide_window_scope(&candidates, wid, || {
                        crate::windows::resolve_window_owner(pid, wid)
                    });
                }
                // 【補足】救済策: ウィンドウに付属するシート（sheets.rs）を探して候補に加え、再判定する。
                if matches!(decision.scope, WindowScope::AxUnresolved { .. }) {
                    let (sheets, discovery_complete) =
                        super::sheets::copy_attached_sheets(&top_level);
                    complete &= discovery_complete;
                    if discovery_complete {
                        for sheet in sheets {
                            let element = sheet.element.as_ptr() as AXUIElementRef;
                            if !top_level
                                .iter()
                                .any(|&seen| CFEqual(seen as CFTypeRef, element as CFTypeRef) != 0)
                            {
                                CFRetain(element as CFTypeRef);
                                top_level.push(element);
                                candidates.push(TopLevelCandidate::new("AXSheet", sheet.window_id));
                            }
                        }
                        decision = decide_window_scope(&candidates, wid, || {
                            crate::windows::resolve_window_owner(pid, wid)
                        });
                    }
                }
                // 【補足】救済策: 別プロセスで描画されるリモートウィンドウを CGWindowID から直接探す。
                // 高コストなので 'resolve ループ全体で 1 回だけ、かつここまでの読み取りが完全なときだけ行う。
                if !remote_probe_attempted
                    && complete
                    && matches!(decision.scope, WindowScope::AxUnresolved { .. })
                {
                    remote_probe_attempted = true;
                    if let Some(window) = copy_remote_window_for_id(pid, wid, deadline) {
                        let candidate = describe(window, &mut complete, Some(wid));
                        if complete && candidate.role == "AXWindow" {
                            top_level.push(window);
                            candidates.push(candidate);
                            decision = decide_window_scope(&candidates, wid, || {
                                crate::windows::resolve_window_owner(pid, wid)
                            });
                        } else {
                            CFRelease(window as CFTypeRef);
                        }
                    }
                }
                // 【補足】それでも見つからない場合、アプリ起動直後でウィンドウがまだ AX に現れていない
                // 可能性がある。launch.rs が待機時間を返せば、取得済みの参照を解放して少し待ち、
                // 'resolve ループを最初からやり直す。期限切れなら不完全として打ち切る。
                if matches!(decision.scope, WindowScope::AxUnresolved { .. }) {
                    if let Some(pause) =
                        super::launch::retry_pause(pid, launch_deadline, attempt_started)
                    {
                        for child in top_level {
                            CFRelease(child as CFTypeRef);
                        }
                        std::thread::sleep(pause);
                        if launch_deadline.is_some_and(|limit| Instant::now() >= limit) {
                            window_scope = Some(decision.scope);
                            complete = false;
                            super::bindings::note_incomplete(
                                "AXWindow",
                                "application launch lookup exhausted its retry budget",
                            );
                            break 'resolve (Vec::new(), Vec::new());
                        }
                        continue 'resolve;
                    }
                    if launch_deadline.is_some() && super::launch::is_still_launching(pid) {
                        complete = false;
                        super::bindings::note_incomplete(
                            "AXWindow",
                            "application is still launching; exact window is unavailable",
                        );
                    }
                }
                let walk = decision
                    .walk
                    .iter()
                    .map(|&index| top_level[index])
                    .collect();
                window_scope = Some(decision.scope);
                walk
            } else {
                top_level.to_vec()
            };

            break (walk_these, top_level);
        };

        // 【補足】アプリ向けモードで対象ウィンドウが確定していて、かつメニューが開いている場合は、
        // ウィンドウの代わりに開いているメニューだけを辿る（AppMenu モード）。メニュー表示中に
        // エージェントが必要なのはメニュー項目であり、ウィンドウ全体を返すとノイズになるため。
        let mut mode = if app_context {
            WalkMode::AppWindow
        } else {
            WalkMode::Legacy
        };
        let open_menu = if app_context
            && window_scope
                .as_ref()
                .is_some_and(|scope| scope.is_matched())
        {
            let (menu, menu_complete) = super::bindings::copy_open_menu_context(app_elem);
            complete &= menu_complete;
            menu
        } else {
            None
        };
        if let Some(menu) = open_menu {
            walk_these = vec![menu];
            mode = WalkMode::AppMenu;
        }

        // Walk each top-level child at depth 0.
        // トップレベルの各子を深さ 0 から走査する。
        let mut visited_identities = HashSet::new();
        for child in walk_these {
            walk_element(
                child,
                0,
                None,
                false,
                mode,
                &mut visited_identities,
                &mut nodes,
                &mut lines,
                &mut index_counter,
                &mut visited_count,
                &mut truncated,
                &mut complete,
                max_elements,
                max_depth,
                deadline,
                &mut observation_budget,
                &mut web_area_seen,
            );
        }

        if !super::enablement::complete_chromium_observation(pid, readiness, web_area_seen) {
            complete = false;
            super::bindings::note_incomplete("Chromium accessibility", "web content is not ready");
        }

        if let Some(menu) = open_menu {
            CFRelease(menu as CFTypeRef);
        }

        // Release all top-level elements (copy_children / copy_ax_windows both retain).
        // copy_children と copy_ax_windows はどちらも参照を
        // 保持するため、トップレベルの要素をすべて解放する。
        for child in top_level {
            CFRelease(child as CFTypeRef);
        }

        CFRelease(app_elem as CFTypeRef);
    }

    // 【補足】アプリ向けモードでは、走査で得た nodes を projection.rs で圧縮し、
    // 表示行も format_app_body の形式（操作可能なら先頭に [index]）で作り直す。
    if app_context {
        nodes = super::projection::project_app_nodes(nodes);
        lines = nodes
            .iter()
            .map(|node| {
                (
                    node.depth,
                    match node.element_index {
                        Some(index) => {
                            format!("[{index}] {}", super::projection::format_app_body(node))
                        }
                        None => super::projection::format_app_body(node),
                    },
                )
            })
            .collect();
    }
    let truncated_flag = truncated;
    let raw_markdown = render_lines(&lines);
    let mut tree_markdown = if let Some(q) = query {
        filter_tree(&raw_markdown, q)
    } else {
        raw_markdown
    };

    // 【補足】打ち切りの理由（観測の時間予算／記録の時間予算／件数・深さの上限）に応じて
    // 警告文を末尾に付ける。LLM が「表示されていない要素もある」と理解し、座標クリック等に切り替えられるように。
    if observation_budget.is_some_and(|budget| budget.exhausted) {
        tree_markdown.push_str(
            "\n⚠️  AX tree truncated by the 1-second observation time budget. \
             Listed elements remain valid; missing elements were not observed.",
        );
    } else if truncated_flag && deadline.is_some_and(|deadline| Instant::now() >= deadline) {
        tree_markdown.push_str("\n⚠️  AX tree truncated by the recording time budget.");
    } else if truncated_flag {
        tree_markdown.push_str(&format!(
            "\n⚠️  AX tree truncated by traversal limits ({max_elements} nodes, depth {max_depth}) \
             (app has a very large accessibility tree — Arc, Electron, or similar). \
             Element indices above are still valid. Use pixel clicks for elements \
             not visible in this partial tree."
        ));
    }

    TreeWalkResult {
        tree_markdown,
        nodes,
        complete: complete && !truncated_flag,
        read_complete: complete,
        incomplete_notes: super::bindings::take_incomplete_notes(),
        truncated: truncated_flag,
        window_scope,
    }
}

// 【補足】1 要素を訪問する前段の関門。記録の締め切り超過チェック、同一要素の二重訪問防止
// （AXIdentity の HashSet。AX ツリーは循環や重複参照を含むことがあるため）、観測時間予算の確認を
// 行ってから walk_element_contents に処理を渡す。走査状態は &mut 引数で共有する
// （Rust では可変な共有状態を引数で明示的に引き回すのが一般的）。
#[allow(clippy::too_many_arguments)]
unsafe fn walk_element(
    element: AXUIElementRef,
    depth: usize,
    parent_index: Option<usize>,
    in_web_content: bool,
    mode: WalkMode,
    visited_identities: &mut HashSet<AXIdentity>,
    nodes: &mut Vec<AXNode>,
    lines: &mut Vec<(usize, String)>,
    counter: &mut usize,
    visited_count: &mut usize,
    truncated: &mut bool,
    complete: &mut bool,
    max_elements: usize,
    max_depth: usize,
    deadline: Option<Instant>,
    observation_budget: &mut Option<ObservationWalkBudget>,
    web_area_seen: &mut bool,
) {
    if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
        super::bindings::note_incomplete("walk", "recording time budget exhausted");
        *truncated = true;
        *complete = false;
        return;
    }
    let identity = AXIdentity::retained(element);
    if visited_identities.contains(&identity) {
        return;
    }
    if depth <= max_depth && *visited_count < max_elements {
        if observation_budget
            .as_mut()
            .is_some_and(|budget| !budget.admit())
        {
            super::bindings::note_incomplete("walk", "observation time budget exhausted");
            *truncated = true;
            return;
        }
        visited_identities.insert(identity);
    }
    walk_element_contents(
        element,
        depth,
        parent_index,
        in_web_content,
        mode,
        visited_identities,
        nodes,
        lines,
        counter,
        visited_count,
        truncated,
        complete,
        max_elements,
        max_depth,
        deadline,
        observation_budget,
        web_area_seen,
    );
}

// 【補足】1 要素の属性を読み、AXNode と表示行を作り、子要素へ再帰する本体。処理の流れ:
// 1. 深さ・件数の上限チェック（超えたら truncated）。
// 2. AXRole を読む。役割の無い空の検索欄など特殊ケースは飛ばす。Web 文書ルート以下なら in_web_content。
// 3. Legacy モードではレイアウト用コンテナ（AXScrollArea / AXGroup）は行を作らず、子を同じ深さで辿る。
// 4. タイトル・値（空ならプレースホルダー）・説明・識別子・ヘルプ・アクション一覧を読む。
// 5. 値の書き込み可否、有効/フォーカス/選択可否などを必要な範囲だけ読み、操作可能か（is_actionable）を決める。
// 6. Legacy で操作不可かつ内容も無いノードは行を作らず、子だけを 1 段深く辿る。
// 7. AXNode を作る。操作可能なら element_index を採番し、キャッシュ用に CFRetain する。
// 8. 表示行を追加し、子要素へ再帰する（アプリ向けウィンドウモードではメニューバー項目の中は辿らない）。
// 各属性の読み取り結果は *complete &= ... で集約し、どれか 1 つでも失敗すれば complete=false になる。
#[allow(clippy::too_many_arguments)]
unsafe fn walk_element_contents(
    element: AXUIElementRef,
    depth: usize,
    parent_index: Option<usize>,
    in_web_content: bool,
    mode: WalkMode,
    visited_identities: &mut HashSet<AXIdentity>,
    nodes: &mut Vec<AXNode>,
    lines: &mut Vec<(usize, String)>,
    counter: &mut usize,
    visited_count: &mut usize,
    truncated: &mut bool,
    complete: &mut bool,
    max_elements: usize,
    max_depth: usize,
    deadline: Option<Instant>,
    observation_budget: &mut Option<ObservationWalkBudget>,
    web_area_seen: &mut bool,
) {
    if depth > max_depth {
        super::bindings::note_incomplete("walk", "max_depth exceeded");
        *truncated = true;
        return;
    }
    // Enforce total-node cap — mirrors Swift's maxElements guard.
    // Set the truncated flag only when we actually stop early.
    // Swift の maxElements 判定に合わせて総ノード数を制限する。
    // 打ち切りフラグは実際に途中終了した場合だけ設定する。
    if *visited_count >= max_elements {
        super::bindings::note_incomplete("walk", "max_elements truncated");
        *truncated = true;
        return;
    }
    *visited_count += 1;

    // Messaging timeouts are per AX object, not inherited from the application
    // element, so every descendant must be bounded before any attribute read.
    // AX メッセージのタイムアウトはオブジェクト単位で、アプリケーション要素から
    // 子孫に継承されない。そのため、各子孫でも属性を読む前にタイムアウトを設定する。
    set_messaging_timeout(element, deadline);

    let role_read = copy_string_attr_with_status(element, "AXRole");
    if role_read.complete
        && role_read.value.is_none()
        && super::placeholder::is_empty_search_field_leaf(element)
    {
        return;
    }
    if role_read.complete && role_read.value.is_none() {
        super::bindings::note_incomplete("AXRole", "required role value unavailable");
    }
    *complete &= role_read.complete && role_read.value.is_some();
    let role = role_read.value.unwrap_or_else(|| "AXUnknown".into());
    *web_area_seen |= role == "AXWebArea";

    let in_web_content = in_web_content || is_web_content_role(&role);

    // Skip pure layout containers that have no interesting content.
    // 表示する内容がなく、配置だけに使うコンテナを省く。
    if mode == WalkMode::Legacy && (role == "AXScrollArea" || role == "AXGroup") {
        // Still recurse — children may be interesting. Layout containers
        // collapse, so children inherit the parent's depth AND the same
        // parent_index (no actionable node was emitted here).
        // 子に表示すべき内容があるかもしれないので、再帰は続ける。
        // レイアウト専用コンテナは表示行を作らず、ここでは操作可能なノードも
        // 追加しない。子は親の深さと parent_index の両方を引き継ぐ。
        let children = copy_children_with_status(element);
        *complete &= children.complete;
        for child in children.elements {
            walk_element(
                child,
                depth,
                parent_index,
                in_web_content,
                mode,
                visited_identities,
                nodes,
                lines,
                counter,
                visited_count,
                truncated,
                complete,
                max_elements,
                max_depth,
                deadline,
                observation_budget,
                web_area_seen,
            );
            CFRelease(child as CFTypeRef);
        }
        return;
    }

    // Keep AXTitle and AXDescription SEPARATE so that the tree format matches
    // the Swift reference: title → "title", description → (description).
    // This is critical for Calculator where AXTitle="" but AXDescription="2"
    // (digit buttons). Merging them would produce "2" (quoted) instead of (2)
    // (parens), breaking _find_calc_button which searches for "(2)".
    // Swift 参照実装と表示形式を揃えるため、AXTitle と AXDescription を別々に保持する。
    // タイトルには引用符、説明には丸括弧を付ける。電卓の数字ボタンは AXTitle が
    // 空で AXDescription が「2」。これらを統合すると、期待される丸括弧付きの (2) の代わりに
    // 引用符付きの「2」が表示され、(2) を探す _find_calc_button で見つからなくなる。
    let title_read = copy_string_attr_with_status(element, "AXTitle");
    *complete &= title_read.complete;
    // 【補足】アプリ向けモードでは、AXTitleUIElement（別の要素がこの要素のラベルを担う関連付け）からも
    // タイトルを補う。関連付け先の識別子は projection.rs で重複テキストの削除に使う。
    let title_relation = (mode != WalkMode::Legacy)
        .then(|| super::app_text::associated_title(element, complete))
        .flatten();
    let title = title_read
        .value
        .filter(|value| mode == WalkMode::Legacy || !value.is_empty())
        .or_else(|| title_relation.as_ref().and_then(|(_, title)| title.clone()));
    let title_ui_element = title_relation.map(|(identity, _)| identity);
    // Read AXValue once with enough type information to preserve the existing
    // string-only markdown while also exposing numeric/boolean control state.
    // AXValue は型情報を保って1回だけ読み取る。これにより、従来の文字列専用
    // Markdown を維持しつつ、数値や真偽値のコントロール状態を公開できる。
    let copied_value_read = copy_stringish_attr_with_status(element, "AXValue");
    *complete &= copied_value_read.complete;
    let copied_value = copied_value_read.value;
    let value = copied_value
        .as_ref()
        .and_then(|copied| copied.string_value.clone());
    // AXPlaceholderValue as fallback for empty text fields.
    // 空のテキストフィールドには AXPlaceholderValue を代替値として使う。
    let value = if value
        .as_deref()
        .is_some_and(|value| mode != WalkMode::Legacy || !value.trim().is_empty())
    {
        value
    } else {
        let placeholder = copy_string_attr_with_status(element, "AXPlaceholderValue");
        *complete &= placeholder.complete;
        placeholder.value
    };
    let description_read = copy_string_attr_with_status(element, "AXDescription");
    *complete &= description_read.complete;
    let description = description_read.value;
    let identifier_read = copy_string_attr_with_status(element, "AXIdentifier");
    *complete &= identifier_read.complete;
    let identifier = identifier_read.value;
    let help_read = copy_string_attr_with_status(element, "AXHelp");
    *complete &= help_read.complete;
    let help = help_read.value.filter(|h| !h.trim().is_empty());
    let actions_read = copy_action_names_with_status(element);
    *complete &= actions_read.complete;
    let native_actions = actions_read.actions;
    let has_actionable_action = native_actions.iter().any(|action| {
        mode == WalkMode::Legacy
            || !matches!(action.as_str(), "AXShowAlternateUI" | "AXShowDefaultUI")
    });

    let visible_title = observation_text(title.as_deref(), mode);
    let visible_description = observation_text(description.as_deref(), mode);
    let visible_value = observation_text(value.as_deref(), mode);

    let has_content =
        !visible_title.is_empty() || !visible_description.is_empty() || !visible_value.is_empty();
    // Some native controls expose no AX action names but do expose a writable
    // AXValue. Finder's transient inline-rename field is the important case:
    // rendering it without an element_index leaves an agent able to see the
    // field but unable to call set_value on it. Probe writability only for the
    // small family of value controls so arbitrary display nodes do not pay an
    // extra AX round trip.
    // ネイティブのコントロールには、AX のアクション名がなくても AXValue を書き込めるもの
    // がある。典型例は Finder の名前変更時に一時表示される入力欄。element_index がないと
    // 表示されても set_value で指定できない。表示ノードすべてへの追加の AX 問い合わせを
    // 避けるため、書き込み可否を調べるのは値を持つ一部のコントロールに限る。
    let value_settable = if (!has_actionable_action && role_supports_value_addressing(&role))
        || (mode != WalkMode::Legacy
            && native_actions
                .iter()
                .any(|action| matches!(action.as_str(), "AXIncrement" | "AXDecrement")))
    {
        let settable = is_attribute_settable_with_status(element, "AXValue");
        *complete &= settable.complete;
        settable.value.unwrap_or(false)
    } else {
        false
    };
    let actions = native_actions
        .into_iter()
        .filter(|action| {
            mode == WalkMode::Legacy
                || super::projection::app_action_is_interesting(
                    action,
                    &role,
                    value_settable,
                    |attribute| {
                        let scrollbar = copy_element_attr_with_status(element, attribute);
                        *complete &= scrollbar.complete;
                        if let Some(scrollbar) = scrollbar.value {
                            CFRelease(scrollbar as CFTypeRef);
                            true
                        } else {
                            !scrollbar.complete
                        }
                    },
                )
        })
        .collect::<Vec<_>>();
    // A closed submenu can keep its descendants in AXChildren while reporting
    // those controls disabled. Never assign such a row a live element index:
    // the same native state also causes dispatch to refuse it, and exposing an
    // index for it invites agents to retain an unusable menu target.
    // 閉じたサブメニューが子孫を AXChildren に残しながら、コントロールを無効と
    // 報告することがある。操作自体も同じ状態を見て拒否するので、この行には有効な要素
    // インデックスを与えない。使えないメニュー項目を操作対象として保持させないため。
    let enabled = if mode != WalkMode::Legacy || !actions.is_empty() || value_settable {
        let enabled = copy_bool_attr_with_status(element, "AXEnabled");
        *complete &= enabled.complete;
        enabled.value
    } else {
        None
    };
    let focused = if mode != WalkMode::Legacy {
        let read = copy_bool_attr_with_status(element, "AXFocused");
        *complete &= read.complete;
        read.value
    } else {
        None
    };
    let selectable = if mode != WalkMode::Legacy {
        let selection = is_attribute_settable_with_status(element, "AXSelected");
        *complete &= selection.complete;
        selection.value == Some(true)
    } else {
        false
    };
    let table_row = if selectable && role != "AXTable" {
        let subrole = copy_string_attr_with_status(element, "AXSubrole");
        *complete &= subrole.complete;
        subrole.value.as_deref() == Some("AXTableRow")
    } else {
        false
    };
    let focusable_or_selectable = if mode != WalkMode::Legacy && actions.is_empty() {
        let focus = is_attribute_settable_with_status(element, "AXFocused");
        *complete &= focus.complete;
        focus.value == Some(true) || selectable
    } else {
        selectable
    };
    let is_actionable = is_addressable(
        has_actionable_action,
        value_settable || focusable_or_selectable,
        enabled,
    );

    if mode == WalkMode::Legacy
        && !is_actionable
        && !has_content
        && role != "AXWindow"
        && role != "AXSheet"
    {
        let children = copy_children_with_status(element);
        *complete &= children.complete;
        for child in children.elements {
            walk_element(
                child,
                depth + 1,
                parent_index,
                in_web_content,
                mode,
                visited_identities,
                nodes,
                lines,
                counter,
                visited_count,
                truncated,
                complete,
                max_elements,
                max_depth,
                deadline,
                observation_budget,
                web_area_seen,
            );
            CFRelease(child as CFTypeRef);
        }
        return;
    }

    let element_ptr = element as usize;
    let identity = Some(AXIdentity::retained(element));
    let frame_read = element_screen_rect_with_status(element);
    *complete &= frame_read.complete;
    let frame = frame_read.value;
    // App projection also needs state on descriptive, disabled display nodes.
    // アプリの投影表示では、説明用の無効な表示ノードの状態も必要となる。
    let control_state =
        read_control_state_if_actionable(is_actionable || mode != WalkMode::Legacy, || {
            let value_description = copy_string_attr_with_status(element, "AXValueDescription");
            *complete &= value_description.complete;
            let min_value = copy_number_attr_with_status(element, "AXMinValue");
            *complete &= min_value.complete;
            let max_value = copy_number_attr_with_status(element, "AXMaxValue");
            *complete &= max_value.complete;
            let selected = copy_bool_attr_with_status(element, "AXSelected");
            *complete &= selected.complete;
            ControlState {
                value_state: copied_value
                    .map(|copied| copied.state_value)
                    .filter(|value| mode != WalkMode::Legacy || !value.trim().is_empty())
                    .or_else(|| value.clone())
                    .map(|v| observation_text(Some(&v), mode))
                    .filter(|v| !v.is_empty()),
                value_description: value_description
                    .value
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty()),
                min_value: min_value.value,
                max_value: max_value.value,
                enabled,
                selected: selected.value,
            }
        });
    // 【補足】アプリ向けモードのみ、リッチテキスト（太字等を Markdown 化したもの）とリンクの URL を読む（app_text.rs）。
    let rich_text = (mode != WalkMode::Legacy)
        .then(|| super::app_text::read_rich_text(element, &role, value.as_deref()))
        .flatten();
    let url = (mode != WalkMode::Legacy && role == "AXLink")
        .then(|| super::app_text::element_url(element))
        .flatten();
    let node = if is_actionable {
        let idx = *counter;
        *counter += 1;
        // Retain so the element stays alive in the cache after `copy_children`
        // releases the per-child ref at the end of the caller's loop.
        // 呼び出し元のループ末尾で `copy_children` が各子の参照を解放しても、
        // キャッシュの要素が有効であるよう、ここで参照を追加保持する。
        CFRetain(element as CFTypeRef);
        AXNode {
            element_index: Some(idx),
            role: role.clone(),
            title: if visible_title.is_empty() {
                None
            } else {
                Some(visible_title.clone())
            },
            value: if visible_value.is_empty() {
                None
            } else {
                Some(visible_value.clone())
            },
            description: if visible_description.is_empty() {
                None
            } else {
                Some(visible_description.clone())
            },
            identifier: identifier.clone(),
            rich_text,
            url,
            title_ui_element,
            selectable,
            table_row,
            help: help.clone(),
            actions: actions.clone(),
            element_ptr,
            identity,
            depth,
            parent_element_index: parent_index,
            frame,
            value_state: control_state.value_state.clone(),
            value_description: control_state.value_description.clone(),
            min_value: control_state.min_value,
            max_value: control_state.max_value,
            enabled: control_state.enabled,
            selected: control_state.selected,
            in_web_content,
            focused,
            focusable_or_selectable,
        }
    } else {
        AXNode {
            element_index: None,
            role: role.clone(),
            title: if visible_title.is_empty() {
                None
            } else {
                Some(visible_title.clone())
            },
            value: if visible_value.is_empty() {
                None
            } else {
                Some(visible_value.clone())
            },
            description: if visible_description.is_empty() {
                None
            } else {
                Some(visible_description.clone())
            },
            identifier: identifier.clone(),
            rich_text,
            url,
            title_ui_element,
            selectable,
            table_row,
            help: help.clone(),
            actions: if mode == WalkMode::Legacy {
                vec![]
            } else {
                actions.clone()
            },
            element_ptr,
            identity,
            depth,
            parent_element_index: parent_index,
            frame,
            value_state: control_state.value_state.clone(),
            value_description: control_state.value_description.clone(),
            min_value: control_state.min_value,
            max_value: control_state.max_value,
            enabled: control_state.enabled,
            selected: control_state.selected,
            in_web_content,
            focused,
            focusable_or_selectable,
        }
    };

    // Track this node as the parent for its descendants only when it was
    // assigned an element_index (mirrors what the markdown shows: only
    // indexed rows are addressable in click(element_index=N)).
    // このノードを子孫の親として記録するのは、element_index が割り当てられた場合だけ。
    // Markdown 表示と同じく、click(element_index=N) に指定できるのはインデックス付きの行に限る。
    let next_parent = node.element_index.or(parent_index);

    let line = format_node_line(&node);
    lines.push((depth, line));
    nodes.push(node);

    // 【補足】メニューバー項目の配下（閉じたメニューの中身）は巨大になりがちなので辿らない。
    // メニューを開いた状態で再観測すると AppMenu モードで中身が得られる。
    if mode == WalkMode::AppWindow && role == "AXMenuBarItem" {
        return;
    }

    let children = copy_children_with_status(element);
    *complete &= children.complete;
    for child in children.elements {
        walk_element(
            child,
            depth + 1,
            next_parent,
            in_web_content,
            mode,
            visited_identities,
            nodes,
            lines,
            counter,
            visited_count,
            truncated,
            complete,
            max_elements,
            max_depth,
            deadline,
            observation_budget,
            web_area_seen,
        );
        CFRelease(child as CFTypeRef);
    }
}

// 【補足】Web 文書のルートを表す役割か（AXWebArea、AXDocumentWeb、document など表記揺れを
// 英数字のみ・小文字化して吸収）。その配下は in_web_content=true となり、Web ページ由来の
// （信頼度の低い）内容として区別される。
fn is_web_content_role(role: &str) -> bool {
    let normalized = role
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect::<String>();
    normalized.contains("webarea") || normalized.contains("documentweb") || normalized == "document"
}

#[cfg(test)]
mod web_content_role_tests {
    // 【補足】Web 文書の役割だけが Web 扱いになり、ウィンドウやボタンなどアプリ本体の UI は
    // Web 扱いにならないことを検証する。
    use super::is_web_content_role;

    #[test]
    fn recognizes_native_web_document_roles_without_marking_app_chrome() {
        for role in ["AXWebArea", "AXDocumentWeb", "document"] {
            assert!(is_web_content_role(role), "{role} must start web trust");
        }
        for role in ["AXWindow", "AXButton", "AXToolbar"] {
            assert!(!is_web_content_role(role), "{role} stays native");
        }
    }
}

fn format_node_line(node: &AXNode) -> String {
    format_node_line_with_index(node, node.element_index)
}

// 【補足】リビジョン差分（revision.rs）用の 1 行表現（Legacy 側）。属性を決まった順序・JSON 引用で並べ、
// 同じ状態なら必ず同じ文字列になる（正規形）ようにしている。frame（座標）も含むので、
// 要素の移動も変化として検出される。チェックボックス等は value_state から selected を推定する。
pub(crate) fn format_revision_body(node: &AXNode) -> String {
    let label = node
        .title
        .as_deref()
        .or(node.description.as_deref())
        .or(node.value.as_deref())
        .or(node.identifier.as_deref())
        .unwrap_or_default();
    let mut fields = vec![format!("<{}>", node.role), json_string(label)];
    if let Some(value) = node
        .value_state
        .as_deref()
        .or(node.value.as_deref())
        .filter(|value| !value.is_empty())
    {
        fields.push(format!("value={}", json_string(value)));
    }
    if let Some(description) = node.value_description.as_deref() {
        fields.push(format!("value_description={}", json_string(description)));
    }
    if let (Some(min), Some(max)) = (node.min_value, node.max_value) {
        if min.is_finite() && max.is_finite() && max > min {
            fields.push(format!("min={min}"));
            fields.push(format!("max={max}"));
        }
    }
    if let Some(enabled) = node.enabled {
        fields.push(format!("enabled={enabled}"));
    }
    let selected = node.selected.or_else(|| {
        let role = node.role.to_ascii_lowercase();
        if role.contains("checkbox") || role.contains("radiobutton") {
            node.value_state.as_deref().and_then(|value| match value {
                "1" | "true" | "on" => Some(true),
                "0" | "false" | "off" => Some(false),
                _ => None,
            })
        } else {
            None
        }
    });
    if let Some(selected) = selected {
        fields.push(format!("selected={selected}"));
    }
    if !node.actions.is_empty() {
        let actions = node
            .actions
            .iter()
            .map(|action| {
                let action = action
                    .strip_prefix("AX")
                    .unwrap_or(action)
                    .to_ascii_lowercase();
                if action == "showmenu" {
                    "show_menu".to_owned()
                } else {
                    action
                }
            })
            .collect::<Vec<_>>();
        fields.push(format!(
            "actions={}",
            serde_json::to_string(&actions).expect("string actions serialize")
        ));
    }
    if let Some([x, y, width, height]) = node.frame {
        if [x, y, width, height].into_iter().all(f64::is_finite) {
            fields.push(format!("frame={x},{y},{width},{height}"));
        }
    }
    if node.in_web_content {
        fields.push("in_web_content=true".to_owned());
    }
    fields.join(" ")
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).expect("string serializes")
}

// 【補足】Legacy 形式の 1 行を作る。例: `- [3] AXButton "Save" (保存) [id=save actions=[press]]`
// 角括弧のメタ情報は操作可能なノード（element_index あり）にだけ付ける。
fn format_node_line_with_index(node: &AXNode, rendered_index: Option<usize>) -> String {
    let mut parts = String::new();

    // Common prefix (with or without index).
    // インデックスの有無にかかわらず共通となる行頭部分。
    if let Some(idx) = rendered_index {
        parts.push_str(&format!("- [{}] {}", idx, node.role));
    } else {
        parts.push_str(&format!("- {}", node.role));
    }

    // AXTitle → "title"
    // AXTitle は引用符で囲んで表示する。
    if let Some(t) = &node.title {
        parts.push_str(&format!(" \"{}\"", t));
    }
    // AXValue → = "value"
    // AXValue は等号に続けて、引用符で囲んで表示する。
    if let Some(v) = &node.value {
        parts.push_str(&format!(" = \"{}\"", v));
    }
    // AXDescription → (description) — critical for Calculator digit buttons
    // where AXTitle="" but AXDescription="2".
    // AXDescription は丸括弧で囲む。電卓の数字ボタンでは AXTitle は
    // 空で数字「2」が AXDescription に入るので、この形式が必要。
    if let Some(d) = &node.description {
        parts.push_str(&format!(" ({})", d));
    }

    // Bracketed metadata block (identifier, help, actions).
    // 識別子、ヘルプ、アクションを角括弧内にまとめる。
    if node.element_index.is_some() {
        let mut attrs: Vec<String> = Vec::new();
        if let Some(id) = &node.identifier {
            attrs.push(format!("id={}", id));
        }
        if let Some(h) = &node.help {
            attrs.push(format!("help=\"{}\"", h));
        }
        if !node.actions.is_empty() {
            let action_str = node
                .actions
                .iter()
                .map(|a| a.strip_prefix("AX").unwrap_or(a).to_lowercase())
                .collect::<Vec<_>>()
                .join(",");
            attrs.push(format!("actions=[{}]", action_str));
        }
        if !attrs.is_empty() {
            parts.push_str(" [");
            parts.push_str(&attrs.join(" "));
            parts.push(']');
        }
    }

    parts
}

// 【補足】(深さ, 行) の一覧を、深さ 1 につき空白 2 個でインデントしたテキストにする。
fn render_lines(lines: &[(usize, String)]) -> String {
    let mut out = String::new();
    for (depth, line) in lines {
        for _ in 0..*depth {
            out.push_str("  ");
        }
        out.push_str(line);
        out.push('\n');
    }
    out
}

/// Filter the tree markdown to lines matching `query` plus their ancestor chain.
///
/// ツリーの Markdown を `query` に一致する行とその祖先の行に絞る。
///
/// 【補足】インデント幅から各行の深さを求め、深さごとに「現在の祖先行」を覚えておく。
/// 一致行が見つかったら、まだ出力していない祖先行を上から順に出力してから一致行を出力する
/// （last_emitted_at で同じ祖先の重複出力を防ぐ）。大文字小文字は区別しない。
/// 例: query="save" なら `- AXWindow "Doc"` → `  - [2] AXButton "Save"` のように文脈付きで残る。
fn filter_tree(markdown: &str, query: &str) -> String {
    let needle = query.to_lowercase();
    let lines: Vec<&str> = markdown.lines().collect();

    let mut current_ancestor: Vec<&str> = Vec::new();
    let mut last_emitted_at: Vec<Option<&str>> = Vec::new();
    let mut output: Vec<&str> = Vec::new();

    for line in &lines {
        let depth = leading_indent_depth(line);

        while current_ancestor.len() <= depth {
            current_ancestor.push("");
            last_emitted_at.push(None);
        }
        for emitted_at in last_emitted_at.iter_mut().skip(depth + 1) {
            *emitted_at = None;
        }
        current_ancestor[depth] = line;

        if line.to_lowercase().contains(&needle) {
            for ancestor_depth in 0..depth {
                let ancestor = current_ancestor[ancestor_depth];
                if ancestor.is_empty() {
                    continue;
                }
                if last_emitted_at[ancestor_depth] == Some(ancestor) {
                    continue;
                }
                last_emitted_at[ancestor_depth] = Some(ancestor);
                output.push(ancestor);
            }
            last_emitted_at[depth] = Some(line);
            output.push(line);
        }
    }

    if output.is_empty() {
        return String::new();
    }
    let mut result = output.join("\n");
    result.push('\n');
    result
}

// 【補足】行頭の空白数 / 2 = 深さ（render_lines のインデント規則の逆変換）。
fn leading_indent_depth(line: &str) -> usize {
    let mut count = 0;
    for ch in line.chars() {
        if ch == ' ' {
            count += 1;
        } else {
            break;
        }
    }
    count / 2
}

#[cfg(test)]
mod tests {
    // 【補足】観測時間予算（1 秒）を使い切った状態で walk_element を呼ぶと、新しいノードを追加せず truncated だけを立て、それまでの結果と読み取り成否（complete）は変えないことを検証する。開始時刻を 2 秒前にして予算切れを再現している。
    #[test]
    fn observation_deadline_preserves_completed_prefix_and_read_status() {
        use super::*;
        unsafe {
            let element = AXUIElementCreateApplication(std::process::id() as i32);
            assert!(!element.is_null());
            for reads_ok in [true, false] {
                let mut nodes = vec![AXNode {
                    role: "AXButton".into(),
                    ..Default::default()
                }];
                let mut lines = vec![(0, "completed prefix".into())];
                let mut visited = 1;
                let mut truncated = false;
                let mut complete = reads_ok;
                let mut budget = Some(ObservationWalkBudget {
                    started: Some(Instant::now() - Duration::from_secs(2)),
                    exhausted: false,
                });
                super::super::bindings::reset_incomplete_notes();
                walk_element(
                    element,
                    0,
                    None,
                    false,
                    WalkMode::Legacy,
                    &mut HashSet::new(),
                    &mut nodes,
                    &mut lines,
                    &mut 0,
                    &mut visited,
                    &mut truncated,
                    &mut complete,
                    2000,
                    25,
                    None,
                    &mut budget,
                    &mut false,
                );
                assert!(truncated);
                assert_eq!(complete, reads_ok);
                assert_eq!(visited, 1);
                assert_eq!(nodes.len(), 1);
                assert_eq!(lines, vec![(0, "completed prefix".into())]);
                assert!(super::super::bindings::take_incomplete_notes()
                    .iter()
                    .any(|note| note.contains("observation time budget exhausted")));
            }
            CFRelease(element as CFTypeRef);
        }
    }

    // 【補足】記録の締め切りを過ぎていれば AX 呼び出しの前に停止することを検証する。要素に null ポインタを渡しているので、もし AX を呼べば異常になる＝呼ばないことの確認にもなる。
    #[test]
    fn recording_deadline_stops_before_native_read_and_preserves_partial_tree() {
        use super::*;
        let mut nodes = vec![AXNode {
            role: "AXButton".into(),
            ..Default::default()
        }];
        let mut lines = vec![(0, "completed prefix".into())];
        let mut visited = 1;
        let mut truncated = false;
        let mut complete = true;
        super::super::bindings::reset_incomplete_notes();
        unsafe {
            walk_element(
                std::ptr::null_mut(),
                0,
                None,
                false,
                WalkMode::Legacy,
                &mut HashSet::new(),
                &mut nodes,
                &mut lines,
                &mut 0,
                &mut visited,
                &mut truncated,
                &mut complete,
                2000,
                25,
                Some(Instant::now()),
                &mut None,
                &mut false,
            );
        }
        assert!(truncated);
        assert!(!complete);
        assert_eq!(visited, 1);
        assert_eq!(nodes.len(), 1);
        assert_eq!(lines, vec![(0, "completed prefix".into())]);
        assert!(super::super::bindings::take_incomplete_notes()
            .iter()
            .any(|note| note.contains("recording time budget exhausted")));
    }

    // 【補足】深さ・件数の上限による打ち切りが、既存の読み取り失敗（complete=false）を上書きして隠さないこと、また成功を失敗に変えないことを検証する。
    #[test]
    fn traversal_limits_do_not_hide_read_failures() {
        for (depth, visited) in [(26, 0), (0, 2000)] {
            for reads_ok in [true, false] {
                let mut complete = reads_ok;
                let mut truncated = false;
                let mut visited = visited;
                unsafe {
                    walk_element_contents(
                        std::ptr::null_mut(),
                        depth,
                        None,
                        false,
                        WalkMode::Legacy,
                        &mut HashSet::new(),
                        &mut Vec::new(),
                        &mut Vec::new(),
                        &mut 0,
                        &mut visited,
                        &mut truncated,
                        &mut complete,
                        2000,
                        25,
                        None,
                        &mut None,
                        &mut false,
                    );
                }
                assert!(truncated);
                assert_eq!(complete, reads_ok);
            }
        }
    }

    use super::*;
    use std::cell::Cell;

    // 【補足】アクションが無くても値を書き込めるコントロールは操作対象になること、無効なものはならないこと、値書き込みの問い合わせ対象の役割一覧を検証する。
    #[test]
    fn writable_value_controls_are_addressable_without_actions() {
        assert!(is_addressable(false, true, Some(true)));
        assert!(is_addressable(true, false, None));
        assert!(!is_addressable(false, false, Some(true)));
        assert!(!is_addressable(true, false, Some(false)));

        for role in [
            "AXTextField",
            "AXTextArea",
            "AXComboBox",
            "AXSlider",
            "AXStepper",
            "AXCheckBox",
            "AXRadioButton",
        ] {
            assert!(role_supports_value_addressing(role), "{role}");
        }
        for role in ["AXStaticText", "AXImage", "AXWindow", "AXGroup"] {
            assert!(!role_supports_value_addressing(role), "{role}");
        }
    }

    // 【補足】表示専用ノードでは状態読み取りのクロージャが呼ばれず、操作可能ノードでは 1 回だけ呼ばれることを Cell のカウンタで検証する。
    #[test]
    fn control_state_reads_are_gated_by_actionability() {
        let reads = Cell::new(0);
        let display_only = read_control_state_if_actionable(false, || {
            reads.set(reads.get() + 1);
            ControlState {
                enabled: Some(true),
                ..ControlState::default()
            }
        });
        assert_eq!(reads.get(), 0, "display-only nodes must not read state");
        assert_eq!(display_only.enabled, None);

        let actionable = read_control_state_if_actionable(true, || {
            reads.set(reads.get() + 1);
            ControlState {
                enabled: Some(true),
                ..ControlState::default()
            }
        });
        assert_eq!(reads.get(), 1, "actionable nodes must read state once");
        assert_eq!(actionable.enabled, Some(true));
    }

    // 【補足】format_revision_body の出力が決まった順序・エスケープの正規形で、値・状態・アクション・座標・Web 由来フラグを含むことを検証する。
    #[test]
    fn revision_body_is_canonical_and_includes_model_visible_state() {
        let node = AXNode {
            element_index: Some(4),
            role: "AXButton".to_owned(),
            title: Some("Save \"draft\"\nnow".to_owned()),
            value: None,
            description: None,
            identifier: None,
            rich_text: None,
            url: None,
            title_ui_element: None,
            selectable: false,
            table_row: false,
            help: None,
            actions: vec!["AXPress".to_owned(), "AXShowMenu".to_owned()],
            element_ptr: 0,
            identity: None,
            depth: 1,
            parent_element_index: None,
            frame: Some([1.0, 2.0, 30.0, 40.0]),
            value_state: Some("pending".to_owned()),
            value_description: Some("Pending".to_owned()),
            min_value: None,
            max_value: None,
            enabled: Some(false),
            selected: Some(true),
            in_web_content: true,
            focused: None,
            focusable_or_selectable: false,
        };

        assert_eq!(
            format_revision_body(&node),
            concat!(
                "<AXButton> \"Save \\\"draft\\\"\\nnow\" value=\"pending\" ",
                "value_description=\"Pending\" enabled=false selected=true ",
                "actions=[\"press\",\"show_menu\"] frame=1,2,30,40 ",
                "in_web_content=true",
            )
        );
    }
}

#[cfg(test)]
mod app_text_tests {
    use super::{observation_text, WalkMode};
    use crate::ax::projection::format_app_body;
    use crate::ax::tree::AXNode;
    use cua_driver_core::observation_revision::{
        CapturedNode, ObservationLineage, ObservationMode,
    };

    // 【補足】アプリ向けモードでは空白・改行・多言語文字をそのまま保ち、Legacy では trim することを検証する。
    #[test]
    fn app_capture_preserves_literal_whitespace_and_legacy_stays_trimmed() {
        for value in ["  indented\n", "\n", " \t", "中文_é_🙂\n"] {
            for mode in [WalkMode::AppWindow, WalkMode::AppMenu] {
                assert_eq!(observation_text(Some(value), mode), value);
            }
            assert_eq!(
                observation_text(Some(value), WalkMode::Legacy),
                value.trim()
            );
        }
    }

    // 【補足】末尾の改行が増えただけでもリビジョンの変化（NoChange ではない）として検出されることを検証する。
    #[test]
    fn terminal_newline_changes_are_observable_revision_changes() {
        let capture = |value| {
            vec![CapturedNode {
                identity: "editor",
                depth: 0,
                actionable_index: Some(0),
                body: format_app_body(&AXNode {
                    role: "AXTextArea".into(),
                    value: Some(observation_text(Some(value), WalkMode::AppWindow)),
                    ..Default::default()
                }),
            }]
        };
        let mut lineage = ObservationLineage::new("literal-text", 8)
            .unwrap()
            .for_app();
        let before = lineage.observe(capture("saved"), None, false).unwrap();
        let after = lineage
            .observe(capture("saved\n"), Some(&before.revision_id), false)
            .unwrap();
        assert_ne!(after.mode, ObservationMode::NoChange);
        assert!(after.text.contains("saved\\n"));
    }
}
