//! UI Automation (UIA) tree walking for Windows.
//!
//! Produces the same Markdown format as the macOS AX tree:
//!   `INDENT- [N] ControlType "Name" [value="..." id=... actions=[...]]`
//!   `INDENT- ControlType = "Value"` (non-indexed read-only elements)
//!
//! Uses IUIAutomation COM interface (available Windows 7+).
//! Uses one element-scoped IUIAutomationCacheRequest per visited node. Child
//! discovery is incremental, so the caller's depth/element limits are checked
//! before asking an out-of-process provider for more work.
//!
//! Windows の UI Automation（UIA）ツリーを走査する。
//!
//! macOS の AX ツリーと同じ Markdown 形式で出力する。上の1行目は
//! インデックス付きの要素、2行目はインデックスのない読み取り専用要素を示す。
//!
//! Windows 7 以降で利用できる IUIAutomation COM インターフェースを使う。
//! 訪問したノードごとに、その要素に限定した IUIAutomationCacheRequest を
//! 1つ使う。子を段階的に探索し、他プロセスのプロバイダーに追加処理を
//! 依頼する前に、呼び出し元が指定した深さと要素数の上限を確認する。

// 【補足】このファイルの役割: get_window_state ツールの中核。対象ウィンドウのアクセシビリティツリーを
// UIA（UI Automation。Windows がアプリの画面要素をプログラムから読めるよう公開する COM API）で走査し、
//   - LLM に渡すテキスト（tree_markdown。例 `- [3] Button "OK" [actions=[invoke]]`）
//   - 操作用のノード一覧（nodes。COM ポインター・座標・アクションなど）
// を作る。エージェントは `[3]` の番号（element_index）でクリックなどを指示し、tools/impl_.rs が
// cache.rs の ElementCache 経由で該当 COM ポインターを引いて操作する。
// 主な呼び出し元: tools/impl_.rs（get_window_state の walk_tree_bounded_with_progress、invoke_menu の
// invoke_menu_path、settle_node_bindings）、recording_hooks.rs（walk_tree_for_recording）、revision.rs（差分表示）。
// サブモジュール: cache（要素キャッシュ）、fg_bypass（前面化防止）、revision（ツリーの版管理）、
// scroll（スクロール）、windows_enum（トップレベルウィンドウ列挙）。
// 走査の流れ（walk_tree_initialized）:
//   1. IUIAutomation と CacheRequest（1 要素ずつ必要なプロパティ/パターンを一括取得する設定）を作る。
//   2. LibreOffice 等の SAL クラスなら MSAA の走査（crate::msaa）に切り替える。
//   3. walk_incremental_bounded() で深さ優先に再帰走査（上限チェックを各ノードの取得前に行う）。
//   4. 操作可能な要素が 0 件なら、UWP の CoreWindow 対策としてデスクトップのルートから同じ pid の要素を走査し直す。
//   5. 行を Markdown に整形し、query があれば filter_tree() で絞り込む。
// COM ポインターは UiaNode に生の usize で入るため Drop で自動解放されない。必ず ElementCache に渡すか
// settle_node_bindings / release_walk_nodes で解放する必要がある（漏れると COM オブジェクトのリーク）。

use windows::core::{Interface, BSTR};
use windows::Win32::Foundation::S_OK;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IAccessible, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement,
    IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern,
    IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern, IUIAutomationTreeWalker,
    ToggleState_Off, ToggleState_On, TreeScope_Element, UIA_AutomationIdPropertyId,
    UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId, UIA_ExpandCollapsePatternId,
    UIA_HelpTextPropertyId, UIA_InvokePatternId, UIA_IsEnabledPropertyId,
    UIA_IsOffscreenPropertyId, UIA_NamePropertyId, UIA_ProcessIdPropertyId,
    UIA_RangeValuePatternId, UIA_ScrollPatternId, UIA_SelectionItemIsSelectedPropertyId,
    UIA_SelectionItemPatternId, UIA_TextPatternId, UIA_TogglePatternId,
    UIA_ToggleToggleStatePropertyId, UIA_ValuePatternId, UIA_ValueValuePropertyId,
};

pub mod cache;
pub mod fg_bypass;
pub mod revision;
pub mod scroll;
pub mod windows_enum;
pub use cache::ElementCache;
pub use windows_enum::enumerate_top_level_windows;

/// Default cap; callers can override via [`walk_tree_bounded`].
///
/// 既定の上限。[`walk_tree_bounded`] を呼ぶときに変更できる。
pub const DEFAULT_MAX_DEPTH: usize = 25;
/// Default cap; callers can override via [`walk_tree_bounded`].
///
/// 既定の上限。[`walk_tree_bounded`] を呼ぶときに変更できる。
pub const DEFAULT_MAX_TOTAL_ELEMENTS: usize = 5000;

// Historical aliases — referenced by the thin `walk_cached` shim that
// keeps the pre-#22865 call signature compiling. `walk_tree_bounded`
// reads from the caller-supplied caps instead.
// 以前の別名。#22865 より前のシグネチャの呼び出しを引き続き
// コンパイルできるよう、薄い `walk_cached` ラッパーが参照する。
// `walk_tree_bounded` は代わりに呼び出し元の指定する上限を使う。
// 【注意: 実装との差異】`walk_cached` という関数は現在このクレートに存在しないため、これらの定数は
// 実際にはどこからも参照されていない（#[allow(dead_code)] で未使用警告を抑止しているだけ）。
#[allow(dead_code)]
const MAX_DEPTH: usize = DEFAULT_MAX_DEPTH;
#[allow(dead_code)]
const MAX_TOTAL_ELEMENTS: usize = DEFAULT_MAX_TOTAL_ELEMENTS;

/// A single node in the accessibility tree.
///
/// Same shape for the UIA primary path AND the MSAA fallback (used for
/// SAL/VCL window classes — see `msaa.rs`). MSAA-only fields use the
/// `_ptr is IAccessible` / `msaa_role = Some(...)` discriminator.
///
/// アクセシビリティツリーの1つのノード。
///
/// 通常の UIA 経路と、SAL／VCL ウィンドウクラス用の MSAA 代替経路
/// （`msaa.rs` を参照）は同じ形式を使う。MSAA 固有のフィールドは
/// `_ptr is IAccessible` と `msaa_role = Some(...)` で識別する。
#[derive(Clone)]
pub struct UiaNode {
    pub element_index: Option<usize>,
    pub control_type: String,
    pub name: Option<String>,
    pub value: Option<String>,
    pub automation_id: Option<String>,
    pub help_text: Option<String>,
    pub actions: Vec<String>,
    /// UIA RuntimeId candidate. It becomes stable only after the revision
    /// manager confirms continuity with `IUIAutomation::CompareElements`.
    ///
    /// UIA RuntimeId の候補値。リビジョン管理側が `IUIAutomation::CompareElements` で
    /// 要素の同一性が継続していることを確認して初めて安定した ID になる。
    pub runtime_id: Option<Vec<i32>>,
    /// Enabled state reported by UIA. `None` is reserved for fallback
    /// backends that cannot establish it.
    ///
    /// UIA が報告した有効／無効の状態。`None` はこの
    /// 状態を確認できない代替バックエンド用に予約する。
    pub enabled: Option<bool>,
    /// Toggle/selection state when the element exposes one of those patterns.
    ///
    /// 要素がトグルまたは選択のパターンを公開している場合の、その状態。
    pub selected: Option<bool>,
    /// Raw COM pointer (IUIAutomationElement for UIA path, IAccessible for
    /// MSAA path) as usize. Retained — `ElementCache` Drop releases it via
    /// the `kind`-appropriate vtable.
    ///
    /// COM の生ポインターを usize として保持する。UIA 経路では
    /// IUIAutomationElement、MSAA 経路では IAccessible。`ElementCache`
    /// の Drop が `kind` に対応する仮想関数テーブルで参照を解放する。
    pub element_ptr: usize,
    /// Screen-coordinate center, captured at walk time to avoid later COM calls.
    ///
    /// 以後の COM 呼び出しを省くため、走査時に取得しておいた画面座標系の中心。
    pub center_x: i32,
    pub center_y: i32,
    /// Full screen-coord rect (left, top, right, bottom). Available for
    /// elements that report a meaningful bounding box. Used by the click
    /// tool when `action:"expand"` needs the right-edge offset.
    ///
    /// 画面座標系の境界矩形（左、上、右、下）。意味のある境界を返す要素で利用できる。
    /// クリックツールが `action:"expand"` で右端からのオフセットを必要とする場合に使う。
    pub rect: Option<(i32, i32, i32, i32)>,
    /// MSAA role code (e.g. 0x38 = `ROLE_SYSTEM_BUTTONDROPDOWN`). `Some`
    /// iff this node came from the MSAA walker — the click tool checks
    /// this to route `action:"expand"` to a right-edge SendInput click
    /// instead of an unsupported UIA pattern lookup.
    ///
    /// MSAA のロールコード（例として 0x38 は `ROLE_SYSTEM_BUTTONDROPDOWN`）。MSAA の走査で
    /// 得たノードの場合だけ `Some` になる。クリックツールはこの値を見て、`action:"expand"` を
    /// 未対応の UIA パターン検索に渡さず、右端への SendInput クリックに振り分ける。
    pub msaa_role: Option<i32>,
    /// Depth in the rendered markdown tree (matches the `lines` indent
    /// level). Defaults to 0 when the node came from a builder that
    /// doesn't track depth.
    ///
    /// Markdown 表示ツリー内の深さ。`lines` のインデント段数に
    /// 一致する。深さを追跡しないビルダーで作ったノードの既定値は 0。
    pub depth: usize,
    /// `element_index` of the nearest actionable ancestor, if any.
    /// Mirrors the markdown's parent-of-this-row.
    ///
    /// 操作可能な最も近い祖先がある場合、その `element_index`。
    /// Markdown 表示におけるこの行の親に対応する。
    pub parent_element_index: Option<usize>,
    /// True when this node is below a UIA Document control. Browser-owned
    /// consent chrome must never match renderer-controlled descendants.
    ///
    /// UIA の Document コントロールの子孫なら true。ブラウザー自身が表示する
    /// 同意 UI と、レンダラーが制御する子孫要素を取り違えてはならない。
    pub in_web_content: bool,
}

// 【補足】ツリーをどちらの API で取得したか。COM ポインターの型（IUIAutomationElement か IAccessible か）を
// 判別して正しく Release するために使う。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UiaBackend {
    Uia,
    Msaa,
}

// 【補足】走査結果。
//   tree_markdown: LLM に見せるテキスト表現（query 指定時は絞り込み後）
//   nodes: 走査で得たノード（COM ポインター付き。所有権の処理が必要）
//   complete: 最後まで問題なく走査できたか / truncated: 上限で打ち切ったか
//   incomplete_notes: 不完全になった理由のコード（例 "uia_max_depth_reached"）
pub struct UiaTreeResult {
    pub tree_markdown: String,
    pub nodes: Vec<UiaNode>,
    pub backend: UiaBackend,
    pub complete: bool,
    pub truncated: bool,
    pub incomplete_notes: Vec<String>,
}

impl UiaTreeResult {
    // 【補足】「読み取りとしては完全」とみなせるか。完全に走査できた場合に加え、不完全の理由が
    // 深さ・要素数の上限による打ち切りだけなら（＝プロバイダーのエラーではなく意図的な制限なら）true。
    // tools/impl_.rs や revision.rs が、差分の基準にしてよいかなどの判断に使う。
    pub fn read_complete(&self) -> bool {
        self.complete
            || (self.truncated
                && !self.incomplete_notes.is_empty()
                && self.incomplete_notes.iter().all(|note| {
                    matches!(
                        note.as_str(),
                        "uia_max_depth_reached" | "uia_max_elements_reached"
                    )
                }))
    }
}

// 【補足】走査がタイムアウトしたときに、それまでに得たノードから「表示専用」の部分結果を作る。
// tools/impl_.rs の get_window_state 処理から呼ばれる。COM ポインターや element_index を消すので、
// エージェントはこの結果の番号でクリックできない（無効なポインターを使わせないため）。
pub(crate) fn partial_tree_result(
    mut nodes: Vec<UiaNode>,
    _lines: Vec<(usize, String)>,
    query: Option<&str>,
    note: &'static str,
) -> UiaTreeResult {
    // A timed-out worker generation is retired immediately after this result.
    // Its COM pointers and element indices therefore cannot be action bindings.
    // Keep the completed accessibility facts as display-only evidence.
    // タイムアウトした世代のワーカーは、この結果を返した直後に退役する。
    // したがって COM ポインターや要素インデックスは操作対象への参照に
    // 使えない。取得済みのアクセシビリティ情報は表示専用として残す。
    for node in &mut nodes {
        node.element_ptr = 0;
        node.element_index = None;
        node.parent_element_index = None;
        node.actions.clear();
    }
    let lines = nodes
        .iter()
        .map(|node| (node.depth, format_node_line(node)))
        .collect::<Vec<_>>();
    let raw = render_lines(&lines);
    UiaTreeResult {
        tree_markdown: query.map_or_else(|| raw.clone(), |query| filter_tree(&raw, query)),
        nodes,
        backend: UiaBackend::Uia,
        complete: false,
        truncated: false,
        incomplete_notes: vec![note.into()],
    }
}

/// Settle every COM reference retained by a completed walk. Actionable
/// pointers may be transferred into ElementCache; every other pointer must be
/// released here because UiaNode stores them as raw integers and has no Drop.
///
/// 完了した走査で保持したすべての COM 参照の所有権を処理する。
/// 操作可能なポインターは ElementCache に移せる。それ以外はここで必ず解放する。
/// UiaNode はポインターを生の整数として格納し、Drop を実装していないため。
pub(crate) fn settle_node_bindings(
    nodes: &mut [UiaNode],
    backend: UiaBackend,
    actionable_transferred: bool,
) {
    for node in nodes {
        if node.element_ptr == 0 {
            continue;
        }
        let transferred = actionable_transferred && node.element_index.is_some();
        if !transferred {
            unsafe {
                match backend {
                    UiaBackend::Uia => {
                        drop(IUIAutomationElement::from_raw(node.element_ptr as *mut _));
                    }
                    UiaBackend::Msaa => {
                        drop(IAccessible::from_raw(node.element_ptr as *mut _));
                    }
                }
            }
        }
        node.element_ptr = 0;
    }
}

// 【補足】走査中の状態を集計する内部構造体。complete() で「完全」から始め、問題が起きるたびに
// incomplete()（理由を重複なしで追加）や truncate()（上限による打ち切り）で更新する。
#[derive(Default)]
struct WalkStatus {
    complete: bool,
    truncated: bool,
    incomplete_notes: Vec<String>,
}

impl WalkStatus {
    fn complete() -> Self {
        Self {
            complete: true,
            ..Self::default()
        }
    }

    fn incomplete(&mut self, note: impl Into<String>) {
        self.complete = false;
        let note = note.into();
        if !self.incomplete_notes.contains(&note) {
            self.incomplete_notes.push(note);
        }
    }

    fn truncate(&mut self, note: &'static str) {
        self.truncated = true;
        self.incomplete(note);
    }
}

/// Walk the UIA tree for the window with the given HWND.
///
/// 指定された HWND のウィンドウの UIA ツリーを走査する。
pub fn walk_tree(hwnd: u64, query: Option<&str>) -> UiaTreeResult {
    walk_tree_bounded(hwnd, query, DEFAULT_MAX_TOTAL_ELEMENTS, DEFAULT_MAX_DEPTH)
}

// 【補足】メニュー系のコントロール種別か（invoke_menu_path のメニュー階層の照合に使う）。
fn is_menu_control(control_type: &str) -> bool {
    matches!(control_type, "Menu" | "MenuBar" | "MenuItem")
}

// 【補足】メニューパス（例 ["File", "Save As"]）に完全一致するノードの位置（nodes の添字）をすべて返す。
// 手順:
//   1. element_index → nodes の添字 の対応表を作る（親をたどるため）。
//   2. 末尾の名前と一致し、無効化されていないメニュー系ノードを候補にする。
//   3. 候補から parent_element_index をたどって祖先のメニュー名を集め、逆順にして（重複を除き）path と比較する。
// 一致が 1 件でなければ（0 件・複数件）呼び出し側がエラーにする。
fn exact_menu_path_matches(nodes: &[UiaNode], path: &[String]) -> Vec<usize> {
    let by_element_index: std::collections::HashMap<usize, usize> = nodes
        .iter()
        .enumerate()
        .filter_map(|(node_index, node)| node.element_index.map(|index| (index, node_index)))
        .collect();

    nodes
        .iter()
        .enumerate()
        .filter_map(|(node_index, node)| {
            if !is_menu_control(&node.control_type)
                || node.enabled == Some(false)
                || node.name.as_deref().map(str::trim) != path.last().map(String::as_str)
            {
                return None;
            }
            let mut lineage = Vec::new();
            let mut cursor = Some(node_index);
            while let Some(current) = cursor {
                let ancestor = &nodes[current];
                if is_menu_control(&ancestor.control_type) {
                    if let Some(name) = ancestor.name.as_deref().map(str::trim) {
                        if !name.is_empty() {
                            lineage.push(name);
                        }
                    }
                }
                cursor = ancestor
                    .parent_element_index
                    .and_then(|index| by_element_index.get(&index).copied());
            }
            lineage.reverse();
            lineage.dedup();
            (lineage == path.iter().map(String::as_str).collect::<Vec<_>>()).then_some(node_index)
        })
        .collect()
}

// 【補足】走査で得たノードの COM ポインターをすべて Release する（ElementCache に渡さない使い捨ての走査用）。
// msaa_role があれば IAccessible、無ければ IUIAutomationElement として解放する。
unsafe fn release_walk_nodes(nodes: Vec<UiaNode>) {
    use windows::Win32::UI::Accessibility::IAccessible;
    for node in nodes {
        if node.element_ptr == 0 {
            continue;
        }
        if node.msaa_role.is_some() {
            drop(IAccessible::from_raw(node.element_ptr as *mut _));
        } else {
            drop(IUIAutomationElement::from_raw(node.element_ptr as *mut _));
        }
    }
}

// 【補足】メニュー要素 1 つを UIA のパターンで操作する。途中の段（final_segment=false）は Expand でサブメニューを開き、
// 使えなければ Invoke。最後の段は Invoke、だめなら SelectionItem.Select を試す。
// ManuallyDrop で包むのは、借りているポインター（所有者は nodes）をこの関数の終わりで Release しないため。
unsafe fn invoke_menu_element(element_ptr: usize, final_segment: bool) -> Result<(), String> {
    let element =
        std::mem::ManuallyDrop::new(IUIAutomationElement::from_raw(element_ptr as *mut _));
    if !final_segment {
        if let Ok(pattern) = element.GetCurrentPattern(UIA_ExpandCollapsePatternId) {
            if let Ok(expand) = pattern.cast::<IUIAutomationExpandCollapsePattern>() {
                return expand
                    .Expand()
                    .map_err(|error| format!("ExpandCollapse.Expand failed: {error}"));
            }
        }
    }
    if let Ok(pattern) = element.GetCurrentPattern(UIA_InvokePatternId) {
        if let Ok(invoke) = pattern.cast::<IUIAutomationInvokePattern>() {
            return invoke
                .Invoke()
                .map_err(|error| format!("InvokePattern.Invoke failed: {error}"));
        }
    }
    if final_segment {
        if let Ok(pattern) = element.GetCurrentPattern(UIA_SelectionItemPatternId) {
            if let Ok(selection) = pattern.cast::<IUIAutomationSelectionItemPattern>() {
                return selection
                    .Select()
                    .map_err(|error| format!("SelectionItem.Select failed: {error}"));
            }
        }
    }
    Err("element exposes no usable native menu pattern".into())
}

/// Resolve and invoke an exact application menu path from fresh UIA state at
/// every hop. No cached element index survives a menu mutation.
///
/// アプリのメニュー階層を1段たどるたびに新しい UIA 状態から対象を正確に
/// 解決し、実行する。メニューが変更される前の要素インデックスは再利用しない。
// 【補足】tools/impl_.rs の invoke_menu ツールから呼ばれる。メニューを開くと UI ツリーが変わるため、
// 段ごとに walk_tree() でツリー全体を取り直し、その段までのパスで対象を特定して操作する。
// 段の間には 80ms 待ってサブメニューの表示を待つ。各段の走査結果は必ず release_walk_nodes で解放する。
pub fn invoke_menu_path(hwnd: u64, path: &[String]) -> Result<(), String> {
    for depth in 0..path.len() {
        let result = walk_tree(hwnd, None);
        let matches = exact_menu_path_matches(&result.nodes, &path[..=depth]);
        let target_index = match matches.as_slice() {
            [index] => *index,
            [] => {
                unsafe { release_walk_nodes(result.nodes) };
                return Err(format!("menu path segment {depth} was not found"));
            }
            _ => {
                unsafe { release_walk_nodes(result.nodes) };
                return Err(format!("menu path segment {depth} is ambiguous"));
            }
        };
        let target = &result.nodes[target_index];
        let error = if target.enabled == Some(false) {
            Some(format!("menu path segment {depth} is disabled"))
        } else if target.msaa_role.is_some() {
            Some(format!(
                "menu path segment {depth} is exposed only through MSAA, not UI Automation"
            ))
        } else {
            unsafe { invoke_menu_element(target.element_ptr, depth + 1 == path.len()) }.err()
        };
        unsafe { release_walk_nodes(result.nodes) };
        if let Some(error) = error {
            return Err(format!("menu path segment {depth}: {error}"));
        }
        if depth + 1 != path.len() {
            std::thread::sleep(std::time::Duration::from_millis(80));
        }
    }
    Ok(())
}

/// Walk the UIA tree with caller-supplied caps. `max_elements`/`max_depth`
/// truncate the walk and the rendered markdown identically. Issue #22865:
/// caps protect against Electron / large web apps that produce 10k+
/// element trees and blow context windows.
///
/// 呼び出し元の指定した上限で UIA ツリーを走査する。`max_elements` と
/// `max_depth` の制限は走査と Markdown 表示の両方に同じように適用する。
/// issue #22865。Electron や大規模 Web アプリでは要素が1万件を超えることが
/// あるので、コンテキストウィンドウを使い切らないように上限を設ける。
pub fn walk_tree_bounded(
    hwnd: u64,
    query: Option<&str>,
    max_elements: usize,
    max_depth: usize,
) -> UiaTreeResult {
    walk_tree_bounded_with_runtime_ids(hwnd, query, max_elements, max_depth, false)
}

// 【補足】collect_runtime_ids=true のとき各ノードの UIA RuntimeId も取得する（revision.rs が
// 前回の走査結果と要素を対応付けるのに使う）。コストがかかるので必要なときだけ有効にする。
pub fn walk_tree_bounded_with_runtime_ids(
    hwnd: u64,
    query: Option<&str>,
    max_elements: usize,
    max_depth: usize,
    collect_runtime_ids: bool,
) -> UiaTreeResult {
    unsafe {
        walk_tree_unsafe(
            hwnd,
            query,
            max_elements,
            max_depth,
            collect_runtime_ids,
            None,
        )
    }
}

/// Incremental variant used by the process-isolated Windows observation
/// worker. Every callback node is display-only (`element_ptr == 0`), so a
/// timed-out partial tree can be returned without exposing invalid bindings.
///
/// 別プロセスで動く Windows の観測ワーカー向けの逐次版。
/// 各コールバックのノードは表示専用（`element_ptr == 0`）とする。
/// タイムアウトで部分ツリーを返す場合も無効な操作対象を公開せずに済む。
pub fn walk_tree_bounded_with_progress(
    hwnd: u64,
    query: Option<&str>,
    max_elements: usize,
    max_depth: usize,
    collect_runtime_ids: bool,
    progress: &mut dyn FnMut(UiaNode, String),
) -> UiaTreeResult {
    unsafe {
        walk_tree_unsafe(
            hwnd,
            query,
            max_elements,
            max_depth,
            collect_runtime_ids,
            Some(progress),
        )
    }
}

// 【補足】COM を MTA（マルチスレッドアパートメント）で初期化してから走査する共通入口。
// 既に初期化済みでもエラーを無視してよい（結果を `let _ =` で捨てている）。
unsafe fn walk_tree_unsafe(
    hwnd: u64,
    query: Option<&str>,
    max_elements: usize,
    max_depth: usize,
    collect_runtime_ids: bool,
    progress: Option<&mut dyn FnMut(UiaNode, String)>,
) -> UiaTreeResult {
    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    walk_tree_initialized(
        hwnd,
        query,
        max_elements,
        max_depth,
        collect_runtime_ids,
        progress,
    )
}

/// The recording caller owns COM initialization through serialization and
/// release of every retained node binding.
///
/// 記録側の呼び出し元が COM の初期化を管理し、シリアライズと、
/// 保持した各ノードの参照の解放が済むまで維持する。
pub(crate) unsafe fn walk_tree_for_recording(hwnd: u64) -> UiaTreeResult {
    walk_tree_initialized(
        hwnd,
        None,
        DEFAULT_MAX_TOTAL_ELEMENTS,
        DEFAULT_MAX_DEPTH,
        false,
        None,
    )
}

// 【補足】走査の本体（手順はファイル冒頭の【補足】を参照）。COM 初期化は呼び出し側の責任。
// progress は 1 ノードごとに呼ばれるコールバック（Java の Consumer に近い）で、逐次的に結果を送るのに使う。
unsafe fn walk_tree_initialized(
    hwnd: u64,
    query: Option<&str>,
    max_elements: usize,
    max_depth: usize,
    collect_runtime_ids: bool,
    mut progress: Option<&mut dyn FnMut(UiaNode, String)>,
) -> UiaTreeResult {
    let automation: IUIAutomation =
        match CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) {
            Ok(a) => a,
            Err(e) => {
                return UiaTreeResult {
                    tree_markdown: format!("UIA init failed: {e}"),
                    nodes: Vec::new(),
                    backend: UiaBackend::Uia,
                    complete: false,
                    truncated: false,
                    incomplete_notes: vec!["uia_initialization_failed".into()],
                }
            }
        };

    // Fetch one visited element at a time. TreeScope_Subtree is deliberately
    // forbidden here: a provider may materialize an unbounded subtree before
    // our max_elements/max_depth guards ever run.
    // 訪問対象の要素を1つずつ取得する。ここでは意図的に TreeScope_Subtree を使わない。使うと、
    // max_elements／max_depth を確認する前にプロバイダーが無制限の部分ツリーを生成し得る。
    let cache_req: IUIAutomationCacheRequest = match automation.CreateCacheRequest() {
        Ok(r) => r,
        Err(e) => {
            return UiaTreeResult {
                tree_markdown: format!("CreateCacheRequest failed: {e}"),
                nodes: Vec::new(),
                backend: UiaBackend::Uia,
                complete: false,
                truncated: false,
                incomplete_notes: vec!["uia_cache_request_failed".into()],
            }
        }
    };

    // Properties to pre-fetch.
    // 先読みするプロパティ。
    for prop in &[
        UIA_ControlTypePropertyId,
        UIA_NamePropertyId,
        UIA_ValueValuePropertyId,
        UIA_AutomationIdPropertyId,
        UIA_HelpTextPropertyId,
        UIA_IsEnabledPropertyId,
        UIA_IsOffscreenPropertyId,
        UIA_BoundingRectanglePropertyId,
        UIA_ToggleToggleStatePropertyId,
        UIA_SelectionItemIsSelectedPropertyId,
    ] {
        let _ = cache_req.AddProperty(*prop);
    }

    // Patterns to pre-fetch (for action detection).
    // 操作可否の判定用に先読みするパターン。
    for pat in &[
        UIA_InvokePatternId,
        UIA_TogglePatternId,
        UIA_SelectionItemPatternId,
        UIA_ExpandCollapsePatternId,
        UIA_ValuePatternId,
        UIA_RangeValuePatternId,
        UIA_TextPatternId,
        UIA_ScrollPatternId,
    ] {
        let _ = cache_req.AddPattern(*pat);
    }

    let _ = cache_req.SetTreeScope(TreeScope_Element);

    // Apply control-view filter (same as ControlViewWalker).
    // ControlViewWalker と同じコントロールビューのフィルターを適用する。
    if let Ok(ctrl_cond) = automation.ControlViewCondition() {
        let _ = cache_req.SetTreeFilter(&ctrl_cond);
    }

    let hwnd_win = windows::Win32::Foundation::HWND(hwnd as *mut _);

    // SAL (LibreOffice / OpenOffice) fallback: ALL SAL-class windows go
    // through the MSAA walker.
    //
    // Two reasons:
    //   1. **Hang avoidance** for SALSUBFRAME / SALMENU / SALTMPSUBFRAME —
    //      VCL's UIA provider hangs on `BuildUpdatedCache(TreeScope.Subtree)`
    //      under the daemon's MTA pool, wasting the 4 s outer timeout.
    //   2. **Role fidelity** for SALFRAME (main document window, Recovery
    //      dialog) — UIA technically walks fine, but the built-in
    //      MSAA→UIA proxy collapses `ROLE_SYSTEM_BUTTONDROPDOWN` (0x38) to
    //      a featureless `SplitButton` with no separable dropdown
    //      affordance. MSAA via oleacc.dll preserves the role, letting
    //      the click tool route `action:"expand"` to a right-edge
    //      SendInput click that opens the dropdown half (e.g. LO Writer
    //      "Font Color" → SALTMPSUBFRAME color picker).
    //
    // The UIA pattern dispatches we lose for SALFRAME (Toggle / Select /
    // ExpandCollapse) only matter for WinUI3 controls, which VCL doesn't
    // host. Net win.
    // LibreOffice／OpenOffice 用の SAL 代替経路。
    // SAL クラスのウィンドウはすべて MSAA の走査を使う。
    //
    // 理由は次の2つ。
    // 1. SALSUBFRAME、SALMENU、SALTMPSUBFRAME で応答が止まるのを避ける。デーモンの
    // MTA プールで VCL の UIA プロバイダーが `BuildUpdatedCache(TreeScope.Subtree)` で
    // 停止し、外側の4秒のタイムアウトを毎回費やしてしまうため。
    // 2. メインの文書ウィンドウや「回復」ダイアログで使う SALFRAME のロールを
    // 正確に保つ。UIA でも走査はできるが、組み込みの MSAA→UIA プロキシは
    // `ROLE_SYSTEM_BUTTONDROPDOWN`（0x38）を、ドロップダウン側だけを指定でき
    // ない `SplitButton` に変換する。oleacc.dll 経由の MSAA はロールを保持する。
    // クリックツールは `action:"expand"` を右端への SendInput クリックに振り分け、
    // たとえば LibreOffice Writer の「Font Color」から SALTMPSUBFRAME の色選択画面を開ける。
    //
    // SALFRAME で使えなくなる UIA の Toggle、Select、ExpandCollapse 各パターンが必要なの
    // は WinUI3 コントロールだけ。VCL はそれをホストしないので、MSAA を使う利点の方が大きい。
    let sal_class: bool = {
        use windows::Win32::UI::WindowsAndMessaging::GetClassNameW;
        let mut buf = [0u16; 64];
        let n = GetClassNameW(hwnd_win, &mut buf);
        n > 0 && String::from_utf16_lossy(&buf[..n as usize]).starts_with("SAL")
    };
    if sal_class {
        return crate::msaa::walk_msaa_tree(hwnd);
    }

    // Resolve only the root here. Each visited node is refreshed separately
    // below, after the caller's limits have been checked.
    // ここで解決するのはルートだけ。各訪問ノードは、
    // 呼び出し元の上限を確認してから個別に状態を取り直す。
    let uncached = match automation.ElementFromHandle(hwnd_win) {
        Ok(e) => e,
        Err(e) => {
            return UiaTreeResult {
                tree_markdown: format!("ElementFromHandle failed: {e}"),
                nodes: Vec::new(),
                backend: UiaBackend::Uia,
                complete: false,
                truncated: false,
                incomplete_notes: vec!["uia_target_resolution_failed".into()],
            }
        }
    };
    let walker = match automation.ControlViewWalker() {
        Ok(walker) => walker,
        Err(e) => {
            return UiaTreeResult {
                tree_markdown: format!("ControlViewWalker failed: {e}"),
                nodes: Vec::new(),
                backend: UiaBackend::Uia,
                complete: false,
                truncated: false,
                incomplete_notes: vec!["uia_tree_walker_failed".into()],
            }
        }
    };

    // 【補足】走査中の集計バッファ。counter は次に振る element_index（操作可能な要素の通し番号）、
    // total は訪問したノード数（max_elements との比較用）。再帰関数に &mut で渡して共有する。
    let mut nodes: Vec<UiaNode> = Vec::new();
    let mut lines: Vec<(usize, String)> = Vec::new();
    let mut counter = 0usize;
    let mut total = 0usize;
    let mut status = WalkStatus::complete();

    walk_incremental_bounded(
        &uncached,
        &walker,
        &cache_req,
        0,
        None,
        false,
        collect_runtime_ids,
        &mut nodes,
        &mut lines,
        &mut counter,
        &mut total,
        max_elements,
        max_depth,
        &mut status,
        &mut progress,
    );

    // Fallback for CoreWindow-class apps (Calculator, Settings, older UWPs).
    // `ElementFromHandle(hwnd)` on a `Windows.UI.Core.CoreWindow` HWND returns
    // an empty wrapper — the actual XAML tree is registered at the desktop
    // root as a separate UIA element with the same ProcessId, not as a child
    // of the hwnd's UIA element. inspect.exe walks from root for these apps;
    // we mirror that here when the primary path yields nothing actionable.
    //
    // Trigger: walk produced zero actionable nodes (the primary path may have
    // still pushed a wrapper-only node — that's why we filter on
    // `element_index.is_some()`).
    //
    // Stage the fallback walk into fresh accumulators and only swap them in
    // if the fallback actually finds actionable elements. Otherwise the
    // wrapper-only node from the primary walk stays the result — better than
    // erasing it AND leaving the consumed `MAX_TOTAL_ELEMENTS` budget intact
    // for the fallback (which would then truncate large trees prematurely).
    // 電卓、設定、以前の UWP など CoreWindow クラスのアプリ向けの代替処理。
    // `Windows.UI.Core.CoreWindow` の HWND に `ElementFromHandle(hwnd)` を呼ぶと、
    // 中身のないラッパーが返る。本来の XAML ツリーはその子ではなく、同じ ProcessId の
    // 独立した UIA 要素としてデスクトップのルートに登録される。inspect.exe と
    // 同様、通常の経路で操作できる要素が見つからなければ、ルートから走査する。
    //
    // 操作可能なノードが 0 個だった場合にこの処理を行う。通常の経路がラッパーだけの
    // ノードを追加している場合があるので、`element_index.is_some()` によって判定する。
    //
    // 代替の走査には新しい集計バッファを使い、操作可能な要素が実際に見つかったとき
    // だけ結果を入れ替える。見つからなければ、通常の走査が取得したラッパーを
    // 結果として残す。結果を消しながら使用済みの `MAX_TOTAL_ELEMENTS` の
    // 枠を引き継ぐと、大きなツリーを必要以上に早く打ち切ってしまう。
    if nodes.iter().filter(|n| n.element_index.is_some()).count() == 0 {
        // SAL targets use the MSAA path above. Keep this guard as a strict
        // defense against ever re-entering their known-hanging UIA provider.
        // SAL 系が通るのは上の MSAA 経路。応答が止まることが分かって
        // いる UIA プロバイダーに再び入らないよう、この判定も厳密に残す。
        let is_sal = {
            use windows::Win32::UI::WindowsAndMessaging::GetClassNameW;
            let mut buf = [0u16; 64];
            let n = GetClassNameW(hwnd_win, &mut buf);
            n > 0 && {
                let class = String::from_utf16_lossy(&buf[..n as usize]);
                class.starts_with("SAL")
            }
        };
        if !is_sal {
            if let Some(target_pid) = pid_from_hwnd(hwnd_win) {
                let mut fallback_nodes: Vec<UiaNode> = Vec::new();
                let mut fallback_lines: Vec<(usize, String)> = Vec::new();
                let mut fallback_counter = 0usize;
                let mut fallback_total = 0usize;
                let mut fallback_status = WalkStatus::complete();

                tracing::debug!(
                    target: "uia",
                    "ElementFromHandle returned empty tree for hwnd 0x{hwnd:x}; \
                     falling back to GetRootElement + filter ProcessId={target_pid}"
                );
                walk_root_by_pid(
                    &automation,
                    &cache_req,
                    &walker,
                    target_pid,
                    collect_runtime_ids,
                    &mut fallback_nodes,
                    &mut fallback_lines,
                    &mut fallback_counter,
                    &mut fallback_total,
                    max_elements,
                    max_depth,
                    &mut fallback_status,
                    &mut progress,
                );

                if fallback_nodes.iter().any(|n| n.element_index.is_some()) {
                    nodes = fallback_nodes;
                    lines = fallback_lines;
                    status = fallback_status;
                    // counter/total aren't read after this point — they're
                    // only used by walk_cached's &mut params for element
                    // indexing inside that call.
                    // ここでの走査以降、counter と total は読まない。この呼び出し中に walk_cached の
                    // 可変参照パラメーターで要素インデックスを付けるためだけの値。
                    // 【注意: 実装との差異】walk_cached という関数は現在このファイルに存在せず、実際に使っているのは
                    // walk_incremental_bounded / walk_root_by_pid の &mut 引数。説明の趣旨（以後読まない）は正しい。
                }
            }
        } else {
            tracing::debug!(
                target: "uia",
                "SAL target hwnd 0x{hwnd:x} returned empty primary tree; \
                 skipping walk_root_by_pid fallback (known hanging provider). \
                 Caller should use press_key/screenshot fallbacks per the get_window_state diagnostic."
            );
            // Return a tree_markdown that mirrors the get_window_state
            // timeout diagnostic so callers get the same actionable
            // fallback options even though the walk itself didn't hit
            // the 4 s outer timeout (because we skipped the hang-prone
            // fallback). Without this the caller sees an empty tree
            // and no error, which is less actionable.
            // get_window_state のタイムアウト診断に合わせた tree_markdown を返す。応答が
            // 止まりやすい代替経路を省いたために外側の4秒のタイムアウトに達しなかった場合でも、
            // 利用側は同じ対処方法を得られる。これがないとエラーの説明もなく空のツリーが返るだけになる。
            let stub = format!(
                "- Window <SAL class — empty primary UIA tree>\n\
                 (SAL providers don't expose modal-dialog children via \
                 ElementFromHandle, and the desktop-root fallback walk that \
                 would normally find them is known to hang. Use one of: \
                 (a) pixel `click(x, y)` off the screenshot `get_window_state` \
                 returns alongside this tree; \
                 (b) `press_key` with `delivery_mode:\"foreground\"` (Esc / Enter / Y / N).)\n"
            );
            return UiaTreeResult {
                tree_markdown: stub,
                nodes: Vec::new(),
                backend: UiaBackend::Uia,
                complete: false,
                truncated: false,
                incomplete_notes: vec!["uia_sal_primary_tree_empty".into()],
            };
        }
    }

    let raw_md = render_lines(&lines);
    let tree_markdown = if let Some(q) = query {
        filter_tree(&raw_md, q)
    } else {
        raw_md
    };

    UiaTreeResult {
        tree_markdown,
        nodes,
        backend: UiaBackend::Uia,
        complete: status.complete,
        truncated: status.truncated,
        incomplete_notes: status.incomplete_notes,
    }
}

/// Resolve the owning process id of `hwnd` via `GetWindowThreadProcessId`.
/// Returns `None` if the API fails or the HWND is invalid.
///
/// `GetWindowThreadProcessId` を使って `hwnd` の所有プロセス ID を取得する。
/// API 呼び出しに失敗した場合や HWND が無効な場合は `None` を返す。
unsafe fn pid_from_hwnd(hwnd: windows::Win32::Foundation::HWND) -> Option<u32> {
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
    let mut pid: u32 = 0;
    let tid = GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if tid == 0 || pid == 0 {
        None
    } else {
        Some(pid)
    }
}

/// Root-walk UIA fallback for apps whose top-level window is a
/// `Windows.UI.Core.CoreWindow` (Calculator, Settings, older UWPs).
///
/// `ElementFromHandle(CoreWindow_hwnd)` returns an empty wrapper for these —
/// the actual XAML tree is registered at the desktop root as a sibling
/// element with the same `ProcessId`. We enumerate the root's children
/// (filtered by `ProcessId == target_pid`) and walk descendants from there,
/// reusing the caller's `cache_req` so the same properties + patterns get
/// pre-fetched as the primary path.
///
/// トップレベルウィンドウのクラスが `Windows.UI.Core.CoreWindow` であるアプリ（電卓、
/// 設定、従来の UWP など）向けに、UIA ルートから走査する代替経路。
///
/// これらのウィンドウに対する `ElementFromHandle(CoreWindow_hwnd)` は空の
/// ラッパーを返す。本来の XAML ツリーは同じ `ProcessId` を持つ兄弟要素として
/// デスクトップルートに登録されている。ルートの子を `ProcessId == target_pid` で
/// 絞り込んで列挙してから子孫を走査する。呼び出し元の `cache_req` を
/// 再利用し、通常の経路と同じプロパティとパターンを先読みする。
#[allow(clippy::too_many_arguments)]
unsafe fn walk_root_by_pid(
    automation: &IUIAutomation,
    cache_req: &IUIAutomationCacheRequest,
    walker: &IUIAutomationTreeWalker,
    target_pid: u32,
    collect_runtime_ids: bool,
    nodes: &mut Vec<UiaNode>,
    lines: &mut Vec<(usize, String)>,
    counter: &mut usize,
    total: &mut usize,
    max_elements: usize,
    max_depth: usize,
    status: &mut WalkStatus,
    progress: &mut Option<&mut dyn FnMut(UiaNode, String)>,
) {
    let root = match automation.GetRootElement() {
        Ok(r) => r,
        Err(e) => {
            tracing::debug!(target: "uia", "GetRootElement failed: {e}");
            status.incomplete("uia_root_resolution_failed");
            return;
        }
    };
    let mut elem = match walker.GetFirstChildElement(&root) {
        Ok(element) => Some(element),
        Err(error) if is_empty_cached_leaf(&error) => None,
        Err(error) => {
            tracing::debug!(target: "uia", "root first child failed: {error}");
            status.incomplete("uia_root_children_failed");
            return;
        }
    };
    // Desktop root discovery is separate from the caller's target-subtree
    // budget, but it is still bounded so a broken desktop provider cannot
    // make an unbounded number of cross-process calls.
    // デスクトップルートの探索は対象部分ツリーの走査枠と別に扱うが、こちらにも上限を設ける。
    // 不調なデスクトッププロバイダーへのプロセス間呼び出しが無制限に増えることを防ぐ。
    for _ in 0..512 {
        let Some(current) = elem.take() else { break };
        // Read ProcessId without a cache — root.FindAll didn't use one.
        // VARIANT for VT_I4 (UIA's ProcessId type) puts the int at
        // Anonymous.Anonymous.Anonymous.lVal; mirrors the read_cached_bool
        // pattern below for VT_BOOL.
        // ルートの FindAll はキャッシュを使わなかったため、ProcessId をキャッシュなしで読む。
        // UIA の ProcessId は VT_I4 で、VARIANT 内の Anonymous.Anonymous.Anonymous.lVal に
        // 整数値が入る。下の VT_BOOL 用 read_cached_bool と同様の読み取り方法。
        let pid: u32 = match current.GetCurrentPropertyValue(UIA_ProcessIdPropertyId) {
            Ok(v) => {
                let raw = v.as_raw();
                if raw.Anonymous.Anonymous.vt != 3
                /* VT_I4 */
                {
                    elem = next_sibling(walker, &current, status);
                    continue;
                }
                raw.Anonymous.Anonymous.Anonymous.lVal as u32
            }
            Err(_) => {
                status.incomplete("uia_root_process_id_failed");
                elem = next_sibling(walker, &current, status);
                continue;
            }
        };
        if pid != target_pid {
            elem = next_sibling(walker, &current, status);
            continue;
        }
        walk_incremental_bounded(
            &current,
            walker,
            cache_req,
            0,
            None,
            false,
            collect_runtime_ids,
            nodes,
            lines,
            counter,
            total,
            max_elements,
            max_depth,
            status,
            progress,
        );
        elem = next_sibling(walker, &current, status);
    }
}

// 【補足】TreeWalker で次の兄弟要素を取得する。末尾に達した（空の結果）なら None、本当のエラーなら
// 「兄弟の読み取り失敗」を status に記録して None を返す（走査はそこで打ち切られるが全体は続行）。
unsafe fn next_sibling(
    walker: &IUIAutomationTreeWalker,
    element: &IUIAutomationElement,
    status: &mut WalkStatus,
) -> Option<IUIAutomationElement> {
    match walker.GetNextSiblingElement(element) {
        Ok(element) => Some(element),
        Err(error) if is_empty_cached_leaf(&error) => None,
        Err(_) => {
            status.incomplete("uia_sibling_read_failed");
            None
        }
    }
}

// 【補足】1 ノードを処理して子を再帰的にたどる、走査の中心となる関数（深さ優先）。手順:
//   1. 深さ・要素数の上限を先に確認する（超えていれば truncate して戻る）。
//   2. refresh_element() でこの要素だけのキャッシュ（プロパティとパターン）を取得する。
//   3. 種別・名前・値・有効状態・アクション（invoke/toggle/...）を読む。
//   4. 操作可能なら element_index を採番し、名前や値があれば表示専用ノードとして、nodes/lines に追加する。
//      COM ポインターは clone（AddRef）してから forget し、usize として UiaNode に持たせる。
//   5. progress コールバックがあれば、ポインターを 0 にした複製を渡す（別プロセスに送っても安全な形）。
//   6. 子要素を順にたどって再帰する。Document の子孫には in_web_content=true を伝播する。
// 引数が多いのは状態を構造体にまとめず &mut で引き回しているため（clippy の警告を allow で抑止）。
#[allow(clippy::too_many_arguments)]
unsafe fn walk_incremental_bounded(
    uncached: &IUIAutomationElement,
    walker: &IUIAutomationTreeWalker,
    cache_req: &IUIAutomationCacheRequest,
    depth: usize,
    parent_index: Option<usize>,
    in_web_content: bool,
    collect_runtime_ids: bool,
    nodes: &mut Vec<UiaNode>,
    lines: &mut Vec<(usize, String)>,
    counter: &mut usize,
    total: &mut usize,
    max_elements: usize,
    max_depth: usize,
    status: &mut WalkStatus,
    progress: &mut Option<&mut dyn FnMut(UiaNode, String)>,
) {
    // These checks happen before BuildUpdatedCache/GetFirstChildElement. The
    // limits therefore bound provider work, not merely the returned vector.
    // BuildUpdatedCache や GetFirstChildElement を呼ぶ前に確認し、
    // 返すベクターの大きさだけでなく、プロバイダーが実行する作業自体を制限する。
    if depth > max_depth {
        status.truncate("uia_max_depth_reached");
        return;
    }
    if *total >= max_elements {
        status.truncate("uia_max_elements_reached");
        return;
    }
    *total += 1;

    let element = match refresh_element(uncached, cache_req) {
        Ok(element) => element,
        Err(error) => {
            tracing::debug!(target: "uia", "element cache refresh failed: {error}");
            status.incomplete("uia_provider_invalidated");
            return;
        }
    };

    let control_type = read_cached_control_type(&element);
    let name = read_cached_bstr_name(&element);
    let value = read_cached_bstr_value(&element);
    let automation_id = read_cached_bstr(&element, UIA_AutomationIdPropertyId);
    let help_text = read_cached_bstr(&element, UIA_HelpTextPropertyId);
    let enabled = read_cached_bool(&element, UIA_IsEnabledPropertyId);
    // Missing UIA state must remain unknown on the structured observation
    // surface. Action discovery keeps its historical best-effort assumption.
    // 欠けた UIA の状態は、構造化観測の応答でも不明のままにする。アクションの
    // 検出で使う従来の、得られた情報で可能な限り判定する挙動は保つ。
    let is_enabled = enabled.unwrap_or(true);
    let selected = read_cached_selected(&element);
    let actions = detect_cached_actions(&element, &control_type, is_enabled);
    let is_actionable = !actions.is_empty() && is_enabled;
    let has_content = name
        .as_deref()
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
        || value
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);

    // 【補足】子に渡す「親の element_index」。このノードが操作可能なら自分の番号、そうでなければ自分の親の番号を引き継ぐ
    // （表示専用ノードを飛ばして、最も近い操作可能な祖先を指すようにする）。
    let mut emitted_parent: Option<usize> = parent_index;
    if is_actionable || has_content {
        let retained: IUIAutomationElement = element.clone();
        let ptr = retained.as_raw() as usize;
        std::mem::forget(retained);

        let node = if is_actionable {
            let idx = *counter;
            *counter += 1;
            let (center_x, center_y, rect) = read_cached_bounding_rect_full(&element);
            emitted_parent = Some(idx);
            UiaNode {
                element_index: Some(idx),
                control_type: control_type.clone(),
                name: name.clone(),
                value: value.clone(),
                automation_id: automation_id.clone(),
                help_text: help_text.clone(),
                actions: actions.clone(),
                runtime_id: if collect_runtime_ids {
                    read_runtime_id(&element)
                } else {
                    None
                },
                enabled,
                selected,
                element_ptr: ptr,
                center_x,
                center_y,
                rect,
                msaa_role: None,
                depth,
                parent_element_index: parent_index,
                in_web_content,
            }
        } else {
            UiaNode {
                element_index: None,
                control_type: control_type.clone(),
                name: name.clone(),
                value: value.clone(),
                automation_id: automation_id.clone(),
                help_text: help_text.clone(),
                actions: vec![],
                runtime_id: if collect_runtime_ids {
                    read_runtime_id(&element)
                } else {
                    None
                },
                enabled,
                selected,
                element_ptr: ptr,
                center_x: 0,
                center_y: 0,
                rect: None,
                msaa_role: None,
                depth,
                parent_element_index: parent_index,
                in_web_content,
            }
        };

        let line = format_node_line(&node);
        lines.push((depth, line.clone()));
        nodes.push(node);
        if let (Some(callback), Some(last)) = (progress.as_deref_mut(), nodes.last()) {
            let mut detached = last.clone();
            detached.element_ptr = 0;
            callback(detached, line);
        }
    }

    if depth == max_depth {
        status.truncate("uia_max_depth_reached");
        return;
    }
    if *total >= max_elements {
        status.truncate("uia_max_elements_reached");
        return;
    }

    let mut child = match walker.GetFirstChildElement(uncached) {
        Ok(child) => Some(child),
        Err(error) if is_empty_cached_leaf(&error) => None,
        Err(_) => {
            status.incomplete("uia_children_read_failed");
            None
        }
    };
    while let Some(current) = child.take() {
        if *total >= max_elements {
            status.truncate("uia_max_elements_reached");
            break;
        }
        walk_incremental_bounded(
            &current,
            walker,
            cache_req,
            depth + 1,
            emitted_parent,
            in_web_content || control_type.eq_ignore_ascii_case("Document"),
            collect_runtime_ids,
            nodes,
            lines,
            counter,
            total,
            max_elements,
            max_depth,
            status,
            progress,
        );
        if *total >= max_elements {
            status.truncate("uia_max_elements_reached");
            break;
        }
        child = next_sibling(walker, &current, status);
    }
}

// 【補足】BuildUpdatedCache で要素 1 つ分のキャッシュを取得する。別プロセスのプロバイダーは一時的に
// 失敗することがあるため、40ms 間隔で最大 3 回再試行し、最後のエラーを返す。
unsafe fn refresh_element(
    element: &IUIAutomationElement,
    cache_req: &IUIAutomationCacheRequest,
) -> windows::core::Result<IUIAutomationElement> {
    const MAX_ATTEMPTS: usize = 3;
    let mut last = None;
    for attempt in 0..MAX_ATTEMPTS {
        match element.BuildUpdatedCache(cache_req) {
            Ok(cached) => return Ok(cached),
            Err(error) => {
                last = Some(error);
                if attempt + 1 != MAX_ATTEMPTS {
                    std::thread::sleep(std::time::Duration::from_millis(40));
                }
            }
        }
    }
    Err(last.expect("cache refresh attempted"))
}

// 【補足】windows クレートは「子が無い」（COM が S_OK で NULL を返す）ことをエラー値として表すため、
// エラーコードが S_OK なら本当の失敗ではなく「空（葉ノード）」とみなす。
fn is_empty_cached_leaf(error: &windows::core::Error) -> bool {
    error.code() == S_OK
}

// 【補足】is_empty_cached_leaf のテスト: 空エラー（S_OK）は葉として扱い、E_FAIL（0x80004005）は扱わないことを確認する。
// これが崩れると、本当のエラーを無視したり、葉ノードを失敗として記録したりしてしまう。
#[cfg(test)]
mod cached_children_tests {
    use super::*;

    #[test]
    fn null_cached_children_are_an_empty_leaf() {
        assert!(is_empty_cached_leaf(&windows::core::Error::empty()));
        assert!(!is_empty_cached_leaf(&windows::core::Error::from_hresult(
            windows::core::HRESULT(0x80004005_u32 as i32),
        )));
    }
}

// 【補足】以下の read_cached_* は、CacheRequest で先読みした値（Cached*）を読むヘルパー。
// 別プロセスへの問い合わせ（Current*）を発生させないので高速。空文字や型違いは None にする。
fn read_cached_control_type(element: &IUIAutomationElement) -> String {
    unsafe {
        element
            .CachedControlType()
            .ok()
            .map(|ct| control_type_name(ct.0))
            .unwrap_or_else(|| "Unknown".into())
    }
}

fn read_cached_bstr_name(element: &IUIAutomationElement) -> Option<String> {
    unsafe {
        let bstr = element.CachedName().ok()?;
        let s = bstr.to_string();
        if s.trim().is_empty() {
            None
        } else {
            Some(s)
        }
    }
}

fn read_cached_bstr_value(element: &IUIAutomationElement) -> Option<String> {
    read_cached_bstr(element, UIA_ValueValuePropertyId)
}

// 【補足】VARIANT の型タグが 8（VT_BSTR、COM の文字列）のときだけ文字列として取り出す。BSTR の所有者は
// variant なので、from_raw で借りた BSTR は forget して二重解放を防ぐ。
fn read_cached_bstr(
    element: &IUIAutomationElement,
    property_id: windows::Win32::UI::Accessibility::UIA_PROPERTY_ID,
) -> Option<String> {
    unsafe {
        let variant = element.GetCachedPropertyValue(property_id).ok()?;
        if variant.as_raw().Anonymous.Anonymous.vt == 8 {
            let bstr = BSTR::from_raw(variant.as_raw().Anonymous.Anonymous.Anonymous.bstrVal);
            let s = bstr.to_string();
            std::mem::forget(bstr);
            if s.trim().is_empty() {
                None
            } else {
                Some(s)
            }
        } else {
            None
        }
    }
}

// 【補足】VARIANT の型タグが 11（VT_BOOL）のときだけ真偽値として読む（COM の真は -1、偽は 0）。
fn read_cached_bool(
    element: &IUIAutomationElement,
    property_id: windows::Win32::UI::Accessibility::UIA_PROPERTY_ID,
) -> Option<bool> {
    unsafe {
        let variant = element.GetCachedPropertyValue(property_id).ok()?;
        if variant.as_raw().Anonymous.Anonymous.vt == 11 {
            Some(variant.as_raw().Anonymous.Anonymous.Anonymous.boolVal != 0)
        } else {
            None
        }
    }
}

/// Read bounding rect as (center_x, center_y, Some((l,t,r,b))). Returns
/// rect=None when the element has no meaningful BoundingRectangle (offscreen
/// containers, structure-only elements).
///
/// 境界矩形を (center_x, center_y, Some((l,t,r,b))) として読み取る。画面外のコンテナや構造だけ
/// を表す要素など、有効な BoundingRectangle を持たないものは rect=None を返す。
fn read_cached_bounding_rect_full(
    element: &IUIAutomationElement,
) -> (i32, i32, Option<(i32, i32, i32, i32)>) {
    unsafe {
        match element.CachedBoundingRectangle() {
            Ok(r) if r.right > r.left && r.bottom > r.top => (
                (r.left + r.right) / 2,
                (r.top + r.bottom) / 2,
                Some((r.left, r.top, r.right, r.bottom)),
            ),
            _ => (0, 0, None),
        }
    }
}

// 【補足】要素が対応する UIA パターンから、エージェントが使えるアクション名の一覧を作る。
// 例: InvokePattern → "invoke"、TogglePattern → "toggle"、ValuePattern/RangeValuePattern → "set_value"。
// この一覧が空でない（かつ有効な）要素だけが「操作可能」として [N] の番号を振られる。
fn detect_cached_actions(
    element: &IUIAutomationElement,
    control_type: &str,
    is_enabled: bool,
) -> Vec<String> {
    if !is_enabled {
        return vec![];
    }
    let mut actions = Vec::new();
    unsafe {
        if element.GetCachedPattern(UIA_InvokePatternId).is_ok() {
            actions.push("invoke".into());
        }
        if element.GetCachedPattern(UIA_TogglePatternId).is_ok() {
            actions.push("toggle".into());
        }
        if element.GetCachedPattern(UIA_SelectionItemPatternId).is_ok() {
            actions.push("select".into());
        }
        if element
            .GetCachedPattern(UIA_ExpandCollapsePatternId)
            .is_ok()
        {
            actions.push("expand".into());
        }
        if element.GetCachedPattern(UIA_ValuePatternId).is_ok() {
            actions.push("set_value".into());
        }
        // RangeValuePattern is exposed by Sliders, ProgressBars, and other
        // numeric-range controls. Without this entry the slider parent
        // gets actions=[] → marked non-actionable → no `[N]` index in the
        // flat tree, making the slider unaddressable by AutomationId.
        // RangeValuePattern はスライダー、プログレスバーなど数値範囲を持つコントロールが
        // 公開する。この項目がないとスライダーの親は actions=[] で操作不能と判定され、
        // 平坦化されたツリーに `[N]` が付かず、AutomationId で指定できなくなる。
        if element.GetCachedPattern(UIA_RangeValuePatternId).is_ok() {
            actions.push("set_value".into());
        }
        if element.GetCachedPattern(UIA_TextPatternId).is_ok() {
            actions.push("text".into());
        }
        if element.GetCachedPattern(UIA_ScrollPatternId).is_ok() {
            actions.push("scroll".into());
        }
    }
    if actions.is_empty() && control_type == "MenuItem" {
        // Some WPF MenuItem peers show up in ControlView with a usable name
        // and bounding rectangle, but without cached Invoke/ExpandCollapse
        // patterns. Index them anyway so click can retry live patterns and then
        // fall back to the coordinate injector if UIA still reports no pattern.
        // 一部の WPF MenuItem のピアは、名前と有効な境界矩形を持つが、キャッシュ
        // した Invoke／ExpandCollapse パターンを持たない状態で ControlView に出る。
        // それでもインデックスを付けておく。クリック時に現在のパターンを調べ直し、
        // それでも UIA が未対応と返した場合は座標指定に切り替えられるため。
        actions.push("invoke".into());
    }
    actions
}

// 【補足】トグル状態（On/Off）または選択状態を読む。どちらのパターンも無い・不定なら None。
fn read_cached_selected(element: &IUIAutomationElement) -> Option<bool> {
    unsafe {
        if let Ok(pattern) = element.GetCachedPattern(UIA_TogglePatternId) {
            if let Ok(toggle) = pattern.cast::<IUIAutomationTogglePattern>() {
                return match toggle.CachedToggleState() {
                    Ok(state) if state == ToggleState_On => Some(true),
                    Ok(state) if state == ToggleState_Off => Some(false),
                    _ => None,
                };
            }
        }
        if let Ok(pattern) = element.GetCachedPattern(UIA_SelectionItemPatternId) {
            if let Ok(selection) = pattern.cast::<IUIAutomationSelectionItemPattern>() {
                return selection
                    .CachedIsSelected()
                    .ok()
                    .map(|selected| selected.as_bool());
            }
        }
    }
    None
}

// 【補足】UIA の RuntimeId（要素の実行時識別子。int 配列）を SAFEARRAY（COM の配列型）から Vec<i32> に変換する。
// 1 次元配列以外や空配列は None。SAFEARRAY は呼び出し側が SafeArrayDestroy で解放する必要がある。
// 内側のクロージャ `(|| { ... })()` は、途中の `?` で抜けても後の SafeArrayDestroy が必ず実行されるようにするための書き方。
fn read_runtime_id(element: &IUIAutomationElement) -> Option<Vec<i32>> {
    unsafe {
        use windows::Win32::System::Ole::{
            SafeArrayDestroy, SafeArrayGetDim, SafeArrayGetElement, SafeArrayGetLBound,
            SafeArrayGetUBound,
        };

        let array = element.GetRuntimeId().ok()?;
        if array.is_null() {
            return None;
        }
        let result = (|| {
            if SafeArrayGetDim(array) != 1 {
                return None;
            }
            let lower = SafeArrayGetLBound(array, 1).ok()?;
            let upper = SafeArrayGetUBound(array, 1).ok()?;
            if upper < lower {
                return None;
            }
            let mut values = Vec::with_capacity((upper - lower + 1) as usize);
            for index in lower..=upper {
                let mut value = 0i32;
                SafeArrayGetElement(
                    array,
                    &index,
                    &mut value as *mut i32 as *mut core::ffi::c_void,
                )
                .ok()?;
                values.push(value);
            }
            (!values.is_empty()).then_some(values)
        })();
        let _ = SafeArrayDestroy(array);
        result
    }
}

// 【補足】UIA の ControlTypeId（50000 番台の数値）を人が読める名前に変換する。Markdown の表示に使う。
fn control_type_name(id: i32) -> String {
    match id {
        50000 => "Button",
        50001 => "Calendar",
        50002 => "CheckBox",
        50003 => "ComboBox",
        50004 => "Edit",
        50005 => "Hyperlink",
        50006 => "Image",
        50007 => "ListItem",
        50008 => "List",
        50009 => "Menu",
        50010 => "MenuBar",
        50011 => "MenuItem",
        50012 => "ProgressBar",
        50013 => "RadioButton",
        50014 => "ScrollBar",
        50015 => "Slider",
        50016 => "Spinner",
        50017 => "StatusBar",
        50018 => "Tab",
        50019 => "TabItem",
        50020 => "Text",
        50021 => "ToolBar",
        50022 => "ToolTip",
        50023 => "Tree",
        50024 => "TreeItem",
        50025 => "Custom",
        50026 => "Group",
        50027 => "Thumb",
        50028 => "DataGrid",
        50029 => "DataItem",
        50030 => "Document",
        50031 => "SplitButton",
        50032 => "Window",
        50033 => "Pane",
        50034 => "Header",
        50035 => "HeaderItem",
        50036 => "Table",
        50037 => "TitleBar",
        50038 => "Separator",
        50039 => "SemanticZoom",
        50040 => "AppBar",
        _ => "Unknown",
    }
    .into()
}

// 【補足】1 ノードを Markdown の 1 行に整形する（インデントは render_lines が付ける）。
// 例: 操作可能 → `- [3] Button "OK" [id=okBtn actions=[invoke]]`、表示専用 → `- Text "Hello" = "値"`。
pub(crate) fn format_node_line(node: &UiaNode) -> String {
    let mut s = String::new();
    if let Some(idx) = node.element_index {
        s.push_str(&format!("- [{}] {}", idx, node.control_type));
        if let Some(n) = &node.name {
            s.push_str(&format!(" \"{}\"", n));
        }
        let mut attrs = Vec::new();
        if let Some(v) = &node.value {
            attrs.push(format!("value=\"{}\"", v));
        }
        if let Some(id) = &node.automation_id {
            attrs.push(format!("id={}", id));
        }
        if let Some(h) = &node.help_text {
            attrs.push(format!("help=\"{}\"", h));
        }
        if !node.actions.is_empty() {
            attrs.push(format!("actions=[{}]", node.actions.join(",")));
        }
        if !attrs.is_empty() {
            s.push_str(&format!(" [{}]", attrs.join(" ")));
        }
    } else {
        s.push_str(&format!("- {}", node.control_type));
        if let Some(n) = &node.name {
            s.push_str(&format!(" \"{}\"", n));
        }
        if let Some(v) = &node.value {
            s.push_str(&format!(" = \"{}\"", v));
        }
    }
    s
}

// 【補足】revision.rs が版の比較・差分表示に使う、ノードの詳細な文字列表現（`<Button> "OK" enabled=true frame=...` など）。
// 文字列値は serde_json でエスケープして、空白や引用符を含んでも曖昧にならないようにしている。
pub(crate) fn format_revision_body(node: &UiaNode) -> String {
    let label = node
        .name
        .as_deref()
        .or(node.value.as_deref())
        .or(node.automation_id.as_deref())
        .or(node.help_text.as_deref())
        .unwrap_or_default();
    let mut fields = vec![
        format!("<{}>", node.control_type),
        serde_json::to_string(label).expect("string labels serialize"),
    ];
    if let Some(value) = node.value.as_deref().filter(|value| !value.is_empty()) {
        fields.push(format!(
            "value={}",
            serde_json::to_string(value).expect("string values serialize")
        ));
    }
    if let Some(automation_id) = node
        .automation_id
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        fields.push(format!(
            "automation_id={}",
            serde_json::to_string(automation_id).expect("string ids serialize")
        ));
    }
    if let Some(enabled) = node.enabled {
        fields.push(format!("enabled={enabled}"));
    }
    if let Some(selected) = node.selected {
        fields.push(format!("selected={selected}"));
    }
    if !node.actions.is_empty() {
        fields.push(format!(
            "actions={}",
            serde_json::to_string(&node.actions).expect("string actions serialize")
        ));
    }
    if let Some((left, top, right, bottom)) = node.rect {
        fields.push(format!(
            "frame={left},{top},{},{}",
            (right - left).max(0),
            (bottom - top).max(0)
        ));
    }
    if node.in_web_content {
        fields.push("in_web_content=true".into());
    }
    fields.join(" ")
}

// 【補足】format_revision_body の簡略版（座標や AutomationId を含まない）。revision.rs がアプリ単位の表示で使う【推測】。
pub(crate) fn format_app_revision_body(node: &UiaNode) -> String {
    let label = node
        .name
        .as_deref()
        .or(node.value.as_deref())
        .or(node.automation_id.as_deref())
        .or(node.help_text.as_deref())
        .unwrap_or_default();
    let mut fields = vec![
        node.control_type.clone(),
        serde_json::to_string(label).expect("string labels serialize"),
    ];
    if let Some(value) = node
        .value
        .as_deref()
        .filter(|value| *value != label && !value.is_empty())
    {
        fields.push(format!(
            "value={}",
            serde_json::to_string(value).expect("string values serialize")
        ));
    }
    if node.enabled == Some(false) {
        fields.push("disabled".into());
    }
    if node.selected == Some(true) {
        fields.push("selected".into());
    }
    if !node.actions.is_empty() {
        fields.push(format!(
            "actions={}",
            serde_json::to_string(&node.actions).expect("string actions serialize")
        ));
    }
    fields.join(" ")
}

// 【補足】(深さ, 行) の一覧を、深さ 1 につき空白 2 つでインデントした Markdown テキストにする。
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

// 【補足】query（大文字小文字無視の部分一致）を含む行と、その祖先の行だけを残す。
// ancestors[d] に各深さの直近の行を覚えておき、一致した行の前に未出力の祖先を出力することで、
// 絞り込み後も階層構造（どのウィンドウ/グループの中の要素か）が分かるようにしている。
// 例: query="ok" → `- Window "Dialog"` / `  - [3] Button "OK"` のように親も残る。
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
