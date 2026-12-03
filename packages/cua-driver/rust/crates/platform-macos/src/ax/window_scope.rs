//! Pure decision logic for scoping an AX walk to one requested CGWindowID.
//!
//! Split out of [`super::tree`] so the decision — which is where issue #2237's
//! silent menu-bar-only "success" came from — is testable without a
//! WindowServer.
//!
//! **Structural invariant:** the walk set is non-empty ONLY for
//! [`WindowScope::Matched`]. Every failure variant walks nothing, so no
//! unresolved scope can produce a healthy-looking tree of some *other* surface
//! (the app's menu bar) that a caller would then click by `element_index`.
//!
//! 指定された1個の CGWindowID に AX ツリーの走査対象を絞る、副作用のない判定をまとめる。
//!
//! issue #2237 でメニューバーだけを返して正常終了していた原因は、この判定にあった。
//! WindowServer を使わずにテストできるよう [`super::tree`] から切り出した。
//!
//! 構造上、走査対象が空でないのは [`WindowScope::Matched`] の場合だけ。どの失敗状態でも
//! 何も走査しないので、対象を解決できなかった場合に別の UI（アプリのメニューバー）を
//! 正常なツリーに見せかけて返し、利用側が `element_index` でクリックしてしまうことはない。

// 【補足】このファイルの役割: 「エージェントが指定したウィンドウ ID（CGWindowID）に対応する AX 要素はどれか」
// を判定する純粋関数群（副作用なし＝ macOS 無しでも単体テストできる）。
// - 主な呼び出し元: ax/tree.rs の AX ツリー走査（decide_window_scope）、
//   tools/get_window_state.rs（scope_from_owner で AX 走査前に早期判定）。
// - 用語: CGWindowID = macOS のウィンドウサーバーが振るウィンドウ番号。AX（Accessibility）側の要素とは
//   別体系なので、_AXUIElementGetWindow という非公開 API（SPI）で対応付ける。
// - 失敗時は「何も走査しない」ことが最重要。誤って別の UI を返すと、エージェントがそのインデックスで
//   無関係なボタンをクリックしてしまう（issue #2237）。
use crate::windows::WindowOwner;

/// What the requested `window_id` turned out to be.
///
/// 要求された `window_id` を照合した結果。
// 【補足】Rust の enum は「値を持てる列挙型」（Java の sealed interface + record に近い）。
// OwnerPidMismatch のように variant ごとに別のデータを持たせられる。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WindowScope {
    /// An AXWindow or attached AXSheet reported the requested CGWindowID.
    ///
    /// AXWindow またはそれに付属する AXSheet の CGWindowID が、要求された値と一致した。
    Matched,
    /// WindowServer has no record of the requested CGWindowID — closed,
    /// stale, or fabricated.
    ///
    /// WindowServer に要求された CGWindowID の記録がない。
    /// 閉じたウィンドウ、古い ID、実在しない ID などが該当する。
    NotFound,
    /// The CGWindowID exists but another process owns it. macOS hosts every
    /// sandboxed app's Open/Save panel out-of-process, so this is a routine
    /// shape, not an exotic race.
    ///
    /// CGWindowID は存在するが、別のプロセスの所有である。macOS ではサンドボックス化された
    /// 各アプリの「開く」「保存」パネルを別プロセスでホストするため、これは日常的に起きる。
    OwnerPidMismatch {
        owner_pid: i32,
        owner_app_name: String,
    },
    /// The CGWindowID exists under the requested pid, but no top-level
    /// AXWindow claims it. The screenshot is still the requested window; the
    /// AX surface is not, so callers report a degraded (empty-tree) snapshot
    /// rather than an error.
    ///
    /// CGWindowID は指定 PID の所有だが、対応するトップレベルの AXWindow がない。
    /// スクリーンショットは要求どおりのウィンドウを映すものの、対応する AX 表現を
    /// 取得できない。そのため、エラーにはせず、ツリーの空な制限付きスナップショットを返す。
    AxUnresolved { ax_window_count: usize },
}

impl WindowScope {
    /// True only when the requested window's own AX surface was found.
    /// Element caches and element-token snapshots may be written only then.
    ///
    /// 要求されたウィンドウ自体の AX 表現が見つかったときだけ true。この場合
    /// に限り、要素キャッシュと要素トークンのスナップショットに書き込める。
    pub fn is_matched(&self) -> bool {
        matches!(self, WindowScope::Matched)
    }
}

/// A top-level child of the application AX element, reduced to the two facts
/// the scoping decision needs.
///
/// アプリケーションの AX 要素の直下にある子について、
/// 対象ウィンドウの判定に必要な2つの情報を抜き出したもの。
#[derive(Debug, Clone)]
pub struct TopLevelCandidate {
    pub role: String,
    /// AXSubrole for top-level windows. Dialog-like windows must not inherit
    /// the application's menu bar into their window-scoped snapshot.
    ///
    /// トップレベルウィンドウの AXSubrole。ダイアログに相当するウィンドウの
    /// スナップショットにアプリケーションのメニューバーを含めてはならない。
    pub subrole: Option<String>,
    /// Stable AppKit AX identifier, when exposed. Tahoe's Open/Save panels
    /// report `AXStandardWindow` rather than a dialog subrole, but identify
    /// themselves as `open-panel` / `save-panel`.
    ///
    /// AppKit が公開する場合に取得できる安定した AX 識別子。Tahoe の
    /// 「開く」「保存」パネルは、ダイアログのサブロールではなく `AXStandardWindow` を
    /// 返すが、識別子 `open-panel` と `save-panel` で判別できる。
    pub identifier: Option<String>,
    /// `_AXUIElementGetWindow` result, when the SPI resolved one. Only read
    /// for `AXWindow` and `AXSheet` roles.
    ///
    /// SPI がウィンドウを解決できた場合の `_AXUIElementGetWindow` の
    /// 結果。ロールが `AXWindow` または `AXSheet` のときだけ読む。
    pub ax_window_id: Option<u32>,
}

// 【補足】new / with_subrole / with_identifier はビルダー風のコンストラクタ（テストや tree.rs で使う）。
// impl Into<String> を受けるので &str も String も渡せる。
impl TopLevelCandidate {
    pub fn new(role: impl Into<String>, ax_window_id: Option<u32>) -> Self {
        Self {
            role: role.into(),
            subrole: None,
            identifier: None,
            ax_window_id,
        }
    }

    pub fn with_subrole(mut self, subrole: impl Into<String>) -> Self {
        self.subrole = Some(subrole.into());
        self
    }

    pub fn with_identifier(mut self, identifier: impl Into<String>) -> Self {
        self.identifier = Some(identifier.into());
        self
    }

    // 【補足】ダイアログ相当（シート・ダイアログ系サブロール・ファイルパネル）か。
    // true のときは対象のスナップショットからアプリのメニューバーを除く（ダイアログ表示中は
    // メニュー操作が意味をなさず、誤操作の元になるため）。
    fn is_dialog_like(&self) -> bool {
        self.role == "AXSheet"
            || self
                .subrole
                .as_deref()
                .is_some_and(|s| matches!(s, "AXDialog" | "AXSystemDialog" | "AXSheet"))
            || self
                .identifier
                .as_deref()
                .is_some_and(|id| matches!(id, "open-panel" | "save-panel"))
    }
}

/// The scope conclusion plus which candidates to walk at depth 0.
///
/// ウィンドウの判定結果と、深さ 0 で走査する候補。
#[derive(Debug, Clone, PartialEq)]
pub struct ScopeDecision {
    pub scope: WindowScope,
    /// Indices into the candidate slice. Empty for every non-`Matched` scope.
    ///
    /// 候補スライス内のインデックス。`Matched` 以外のどの状態でも空になる。
    pub walk: Vec<usize>,
}

/// The scope conclusion reachable from CGWindowList alone, before any AX work.
///
/// `None` means the window exists under the requested pid, so only the AX walk
/// can decide between [`WindowScope::Matched`] and
/// [`WindowScope::AxUnresolved`].
///
/// AX の処理を始める前に CGWindowList の情報だけで判断できる範囲。
///
/// `None` は、要求時の PID がウィンドウを所有していることを示す。
/// [`WindowScope::Matched`] と [`WindowScope::AxUnresolved`] の
/// どちらになるかは AX の走査を行って初めて判定できる。
///
/// 【補足】WindowOwner（windows.rs で CGWindowList から求めたウィンドウの所有者）を WindowScope に写像する。
/// - SamePid → None（まだ判断できない。AX 走査が必要）
/// - Unknown → NotFound（ウィンドウが存在しない）
/// - ForeignPid → OwnerPidMismatch（別プロセスのウィンドウ）
pub fn scope_from_owner(owner: &WindowOwner) -> Option<WindowScope> {
    match owner {
        WindowOwner::SamePid => None,
        WindowOwner::Unknown => Some(WindowScope::NotFound),
        WindowOwner::ForeignPid {
            owner_pid,
            owner_app_name,
        } => Some(WindowScope::OwnerPidMismatch {
            owner_pid: *owner_pid,
            owner_app_name: owner_app_name.clone(),
        }),
    }
}

/// Decide what a window-scoped walk of `candidates` should cover.
///
/// `resolve_owner` is only invoked when no candidate claims `requested` — the
/// CGWindowList enumeration it performs is wasted work on the happy path.
///
/// ウィンドウ単位で `candidates` のどこまでを走査するか決定する。
///
/// `resolve_owner` は、どの候補も `requested` に一致しない場合だけ
/// 呼び出す。一致したときにまで CGWindowList を列挙する必要はない。
///
/// 【補足】判定の流れ:
/// 1. 役割が AXWindow / AXSheet で、ax_window_id が requested と一致する候補を集める。
/// 2. ちょうど 1 件でなければ（0 件、または複数が同じ ID を主張して一意に決まらない）、
///    resolve_owner() で WindowServer に所有者を問い合わせ、NotFound / OwnerPidMismatch / AxUnresolved を返す。
///    いずれも walk は空。
/// 3. 一致したのが AXSheet なら、念のため所有者も確認し、同じ PID ならそのシートだけを走査する。
/// 4. 一致したのが AXWindow なら、そのウィンドウと「ウィンドウ以外のトップレベル子」（メニューバー、
///    シート等）を走査対象にする。ただし対象がダイアログ相当ならメニューバーは除く。
/// resolve_owner を FnOnce（一度だけ呼べるクロージャ）で受け取るのは、必要なときだけ
/// 重い CGWindowList 列挙を行うための遅延評価。
pub fn decide_window_scope<F>(
    candidates: &[TopLevelCandidate],
    requested: u32,
    resolve_owner: F,
) -> ScopeDecision
where
    F: FnOnce() -> WindowOwner,
{
    let matched: Vec<usize> = candidates
        .iter()
        .enumerate()
        .filter(|(_, c)| {
            matches!(c.role.as_str(), "AXWindow" | "AXSheet") && c.ax_window_id == Some(requested)
        })
        .map(|(i, _)| i)
        .collect();

    if matched.len() != 1 {
        // Nothing claims the id. Ask WindowServer *why*: a fabricated/stale id
        // and a live id owned by another process are different refusals, and a
        // live same-pid id whose AX surface never materialised is not a refusal
        // at all.
        // ID に該当する候補がないので、WindowServer に理由を問い合わせる。実在しない／古い ID と、
        // 別プロセスが所有する有効な ID では、それぞれ拒否理由が異なる。同じ PID に
        // 有効なウィンドウがあり、その AX 表現だけが見つからない場合は拒否する必要がない。
        let scope = scope_from_owner(&resolve_owner()).unwrap_or(WindowScope::AxUnresolved {
            ax_window_count: candidates.iter().filter(|c| c.role == "AXWindow").count(),
        });
        return ScopeDecision {
            scope,
            walk: Vec::new(),
        };
    }

    if candidates[matched[0]].role == "AXSheet" {
        let scope = scope_from_owner(&resolve_owner()).unwrap_or(WindowScope::Matched);
        return ScopeDecision {
            walk: if scope.is_matched() {
                matched
            } else {
                Vec::new()
            },
            scope,
        };
    }

    // Matched: walk the requested window plus the non-window top-level children.
    //
    // The menu bar is deliberately among them. MACOS.md documents a
    // two-snapshot menu flow whose first step reads `AXMenuBarItem` rows
    // straight out of this window-scoped tree, and `get_window_state` is the
    // only tool that returns a subtree — dropping AXMenuBar here would remove
    // menu navigation with no replacement path. Keeping other non-window
    // children is also what `browser/consent_ui.rs` relies on to reach a
    // top-level `AXSheet` consent prompt.
    // 一致した場合は要求されたウィンドウと、ウィンドウ以外のトップレベルの子を走査する。
    //
    // その子には意図的にメニューバーも含める。MACOS.md の2回のスナップショットで
    // メニューを操作する例では、最初にこのツリーの `AXMenuBarItem` 行を直接読む。
    // 部分ツリーを返せるのは `get_window_state` だけなので、ここで AXMenuBar を
    // 除くとメニューをたどれなくなる。ウィンドウ以外の子も残すことで、
    // `browser/consent_ui.rs` からトップレベルの同意ダイアログ `AXSheet` に到達できる。
    let dialog_scope = matched.iter().any(|&i| candidates[i].is_dialog_like());
    let walk = candidates
        .iter()
        .enumerate()
        .filter(|(i, c)| {
            (c.role != "AXWindow" || matched.contains(i))
                && !(dialog_scope && c.role == "AXMenuBar")
        })
        .map(|(i, _)| i)
        .collect();
    ScopeDecision {
        scope: WindowScope::Matched,
        walk,
    }
}

#[cfg(test)]
mod tests {
    // 【補足】decide_window_scope の判定表を網羅的に検証するテスト。候補リストと所有者問い合わせ結果を
    // 手で与え、「一致時に何を走査するか」「失敗時に必ず何も走査しないか」を確認する。
    use super::*;

    // 【補足】サンドボックスアプリの「開く/保存」パネルが別プロセス（Open and Save Panel Service）に
    // 所有されている状況を模したモック。
    fn panel_service_owner() -> WindowOwner {
        WindowOwner::ForeignPid {
            owner_pid: 900,
            owner_app_name: "Open and Save Panel Service".into(),
        }
    }

    // 【補足】候補が一致した場合は所有者問い合わせを省略するはず、ということを検証するためのモック。呼ばれたら panic でテスト失敗。
    fn never_called() -> WindowOwner {
        panic!("owner lookup must be skipped when a candidate claims the id");
    }

    /// The MACOS.md contract: a resolved normal window keeps the menu bar in
    /// its window-scoped tree, so the documented two-snapshot menu flow
    /// (`AXMenuBarItem` → menu item) still works.
    ///
    /// MACOS.md に記載した契約。正常に解決された通常のウィンドウでは、
    /// そのツリーにメニューバーを含め、スナップショットを2回取得し
    /// て `AXMenuBarItem` からメニュー項目をたどれるようにする。
    #[test]
    fn matched_window_walks_window_and_menu_bar() {
        let candidates = [
            TopLevelCandidate::new("AXMenuBar", None),
            TopLevelCandidate::new("AXWindow", Some(11)),
            TopLevelCandidate::new("AXWindow", Some(22)),
        ];
        let d = decide_window_scope(&candidates, 22, never_called);
        assert_eq!(d.scope, WindowScope::Matched);
        assert_eq!(d.walk, vec![0, 2], "menu bar + requested window only");
    }

    // 【補足】シートの ID を指定したらそのシートだけを走査し、所有者が不明・別プロセスなら何も走査しないことを検証する。
    #[test]
    fn exact_sheet_walks_only_its_own_surface() {
        let candidates = [
            TopLevelCandidate::new("AXMenuBar", None),
            TopLevelCandidate::new("AXWindow", Some(11)),
            TopLevelCandidate::new("AXSheet", Some(22)),
            TopLevelCandidate::new("AXSheet", Some(33)),
        ];
        for (requested, index) in [(22, 2), (33, 3)] {
            let decision = decide_window_scope(&candidates, requested, || WindowOwner::SamePid);
            assert_eq!(decision.scope, WindowScope::Matched);
            assert_eq!(decision.walk, vec![index]);
        }
        for owner in [WindowOwner::Unknown, panel_service_owner()] {
            let decision = decide_window_scope(&candidates, 22, || owner);
            assert!(!decision.scope.is_matched());
            assert!(decision.walk.is_empty());
        }
    }

    // 【補足】ウィンドウとシートが同じ ID を主張する（曖昧な）場合は一致扱いにしないことを検証する。
    #[test]
    fn distinct_surfaces_claiming_one_id_do_not_establish_a_unique_target() {
        let candidates = [
            TopLevelCandidate::new("AXWindow", Some(11)),
            TopLevelCandidate::new("AXSheet", Some(11)),
        ];
        let decision = decide_window_scope(&candidates, 11, || WindowOwner::SamePid);
        assert!(!decision.scope.is_matched());
        assert!(decision.walk.is_empty());
    }

    // 【補足】ダイアログ（AXDialog サブロール）を指定したときはメニューバーを走査対象に含めないことを検証する。
    #[test]
    fn matched_dialog_excludes_the_application_menu_bar() {
        let candidates = [
            TopLevelCandidate::new("AXMenuBar", None),
            TopLevelCandidate::new("AXWindow", Some(11)).with_subrole("AXStandardWindow"),
            TopLevelCandidate::new("AXWindow", Some(22)).with_subrole("AXDialog"),
        ];
        let d = decide_window_scope(&candidates, 22, never_called);
        assert_eq!(d.scope, WindowScope::Matched);
        assert_eq!(d.walk, vec![2], "dialog snapshot must not carry AXMenuBar");
    }

    // 【補足】サブロールが通常ウィンドウでも識別子 open-panel のファイルパネルならメニューバーを除くことを検証する。
    #[test]
    fn matched_appkit_file_panel_excludes_the_application_menu_bar() {
        let candidates = [
            TopLevelCandidate::new("AXMenuBar", None),
            TopLevelCandidate::new("AXWindow", Some(11)).with_subrole("AXStandardWindow"),
            TopLevelCandidate::new("AXWindow", Some(22))
                .with_subrole("AXStandardWindow")
                .with_identifier("open-panel"),
        ];
        let d = decide_window_scope(&candidates, 22, never_called);
        assert_eq!(d.scope, WindowScope::Matched);
        assert_eq!(
            d.walk,
            vec![2],
            "AppKit file-panel snapshot must not carry AXMenuBar"
        );
    }

    /// Issue #2237's headline defect: an id nothing claims used to fall through
    /// to `[AXMenuBar, ...]` and return it as a healthy snapshot.
    ///
    /// issue #2237 の主な不具合。以前は、どの要素にも一致しない ID を指定すると
    /// `[AXMenuBar, ...]` にフォールバックし、正常なスナップショットとして返していた。
    #[test]
    fn unresolved_id_is_not_a_menu_bar_success() {
        let candidates = [
            TopLevelCandidate::new("AXMenuBar", None),
            TopLevelCandidate::new("AXWindow", Some(11)),
        ];
        let d = decide_window_scope(&candidates, 67340, || WindowOwner::SamePid);
        assert_eq!(d.scope, WindowScope::AxUnresolved { ax_window_count: 1 });
        assert!(d.walk.is_empty(), "must not walk the menu bar instead");
    }

    // 【補足】別プロセス所有の ID では所有者の PID とアプリ名を報告し、何も走査しないことを検証する。
    #[test]
    fn foreign_id_reports_the_owner_pid() {
        let candidates = [
            TopLevelCandidate::new("AXMenuBar", None),
            TopLevelCandidate::new("AXWindow", Some(11)),
        ];
        let d = decide_window_scope(&candidates, 67340, panel_service_owner);
        assert_eq!(
            d.scope,
            WindowScope::OwnerPidMismatch {
                owner_pid: 900,
                owner_app_name: "Open and Save Panel Service".into(),
            }
        );
        assert!(d.walk.is_empty());
    }

    // 【補足】存在しない（古い）ID は NotFound になることを検証する。
    #[test]
    fn stale_id_is_not_found() {
        let candidates = [TopLevelCandidate::new("AXWindow", Some(11))];
        let d = decide_window_scope(&candidates, 67340, || WindowOwner::Unknown);
        assert_eq!(d.scope, WindowScope::NotFound);
        assert!(d.walk.is_empty());
    }

    /// A top-level `AXSheet` (or any non-window child) must not act as a
    /// wildcard that makes an unmatched id look resolved.
    ///
    /// トップレベルの `AXSheet` やその他のウィンドウ以外の子が
    /// 存在するだけでは、一致しない ID を解決済みとしてはならない。
    #[test]
    fn top_level_sheet_without_the_id_is_not_a_wildcard() {
        let candidates = [
            TopLevelCandidate::new("AXSheet", None),
            TopLevelCandidate::new("AXMenuBar", None),
        ];
        let d = decide_window_scope(&candidates, 67340, || WindowOwner::SamePid);
        assert_eq!(d.scope, WindowScope::AxUnresolved { ax_window_count: 0 });
        assert!(d.walk.is_empty());
    }

    /// A resolved window still carries its sibling sheets — `consent_ui.rs`
    /// walks Chrome's other window ids expecting the consent `AXSheet` as a
    /// top-level non-window child.
    ///
    /// 解決済みのウィンドウには同階層のシートも含める。`consent_ui.rs` は Chrome の他の
    /// ウィンドウ ID をたどり、ウィンドウ以外のトップレベルの子から同意用の `AXSheet` を探す。
    #[test]
    fn matched_window_keeps_sibling_sheets() {
        let candidates = [
            TopLevelCandidate::new("AXSheet", None),
            TopLevelCandidate::new("AXWindow", Some(11)),
        ];
        let d = decide_window_scope(&candidates, 11, never_called);
        assert_eq!(d.scope, WindowScope::Matched);
        assert_eq!(d.walk, vec![0, 1]);
    }

    // 【補足】メニューバーしか無いアプリでは AxUnresolved（ウィンドウ数 0）になり、メニューバーを返さないことを検証する。
    #[test]
    fn menu_bar_only_app_has_no_ax_windows() {
        let candidates = [TopLevelCandidate::new("AXMenuBar", None)];
        let d = decide_window_scope(&candidates, 11, || WindowOwner::SamePid);
        assert_eq!(d.scope, WindowScope::AxUnresolved { ax_window_count: 0 });
        assert!(d.walk.is_empty());
    }

    // 【補足】候補が空なら所有者が何であっても一致せず、何も走査しないことを検証する。
    #[test]
    fn empty_candidate_list_walks_nothing() {
        for owner in [
            WindowOwner::SamePid,
            WindowOwner::Unknown,
            panel_service_owner(),
        ] {
            let d = decide_window_scope(&[], 11, || owner.clone());
            assert!(d.walk.is_empty());
            assert!(!d.scope.is_matched());
        }
    }

    /// The invariant that makes the reported bug unregressable: no failure
    /// variant may ever hand back a walk set.
    ///
    /// 報告された不具合の再発を防ぐ条件。失敗を表すどの
    /// 状態でも、走査する候補を1つも返してはならない。
    #[test]
    fn menu_bar_is_never_walked_alone() {
        let candidates = [
            TopLevelCandidate::new("AXMenuBar", None),
            TopLevelCandidate::new("AXSheet", None),
            TopLevelCandidate::new("AXWindow", Some(11)),
            // An AXWindow whose window-id SPI failed — the ViewBridge-remoted
            // panel shape.
            // ウィンドウ ID 取得用の SPI が失敗した AXWindow。ViewBridge を
            // 介して別プロセスのパネルを表示する場合に見られる。
            TopLevelCandidate::new("AXWindow", None),
        ];
        for owner in [
            WindowOwner::SamePid,
            WindowOwner::Unknown,
            panel_service_owner(),
        ] {
            let d = decide_window_scope(&candidates, 67340, || owner.clone());
            assert!(
                !d.scope.is_matched(),
                "id 67340 is claimed by nothing; scope was {:?}",
                d.scope
            );
            assert!(
                d.walk.is_empty(),
                "failure scope {:?} must walk nothing, got {:?}",
                d.scope,
                d.walk
            );
        }
    }

    // 【補足】scope_from_owner が同じ PID の場合だけ判断を保留（None）することを検証する。
    #[test]
    fn scope_from_owner_defers_only_for_same_pid() {
        assert_eq!(scope_from_owner(&WindowOwner::SamePid), None);
        assert_eq!(
            scope_from_owner(&WindowOwner::Unknown),
            Some(WindowScope::NotFound)
        );
        assert!(matches!(
            scope_from_owner(&panel_service_owner()),
            Some(WindowScope::OwnerPidMismatch { owner_pid: 900, .. })
        ));
    }
}
